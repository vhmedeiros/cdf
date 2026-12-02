import { test, expect } from "@playwright/test";

test.describe("Recuperação de Senha (E2E) — Self-Service e Link Admin", () => {
  const ADMIN_EMAIL = "admin@aula.local";
  const ADMIN_PASS = "admin123456";

  test("Fluxo Mobile (390px): Esqueci minha senha, validação e redefinição completa", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();

    // 1. Cria um aluno temporário via fluxo de convite usando admin autenticado
    await page.goto("/login");
    await page.fill('input[type="email"]', ADMIN_EMAIL);
    await page.fill('input[type="password"]', ADMIN_PASS);
    await Promise.all([
      page.waitForResponse((res) => res.url().includes("/api/v1/sessions") && res.status() === 201),
      page.click('button[type="submit"]'),
    ]);
    await page.waitForURL((url) => !url.pathname.includes("/login"));

    const uniqueEmail = `reset-mobile-${Date.now()}@aula.local`;
    const inviteRes = await page.request.post("/api/v1/admin/invites", {
      data: { email: uniqueEmail, features: ["read:course", "create:note"] },
    });
    expect(inviteRes.status()).toBe(201);
    const { token: inviteToken } = await inviteRes.json();

    // Aceita o convite num contexto limpo
    const studentContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const studentPage = await studentContext.newPage();

    const acceptRes = await studentPage.request.patch(`/api/v1/invites/${inviteToken}`, {
      data: { display_name: "Aluno Mobile Reset", password: "senha-inicial-123" },
    });
    expect(acceptRes.status()).toBe(201);

    // Faz logout para testar o fluxo deslogado
    await studentPage.request.delete("/api/v1/sessions");

    // 2. Acessa /login e navega para /esqueci-senha
    await studentPage.goto("/login");
    const forgotLink = studentPage.locator('a[href="/esqueci-senha"]');
    await expect(forgotLink).toBeVisible();
    await forgotLink.click();
    await studentPage.waitForURL(/\/esqueci-senha/);

    // BottomNav não deve aparecer em /esqueci-senha e não deve haver overflow horizontal
    await expect(studentPage.locator('nav[aria-label="Navegação móvel principal"]')).toBeHidden();
    const hasOverflowForgot = await studentPage.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(hasOverflowForgot).toBe(false);

    // 3. Solicita recuperação e captura o token (retornado em dev/test)
    await studentPage.fill("#forgot-email", uniqueEmail);
    const [resetResponse] = await Promise.all([
      studentPage.waitForResponse(
        (res) => res.url().includes("/api/v1/password-resets") && res.status() === 200,
      ),
      studentPage.click('button[type="submit"]'),
    ]);
    const resetBody = await resetResponse.json();
    expect(resetBody.token).toBeTruthy();

    await expect(studentPage.locator("text=Solicitação registrada")).toBeVisible();

    // 4. Abre /redefinir-senha com token inválido primeiro para validar estado de erro
    await studentPage.goto("/redefinir-senha?token=token-falso-123");
    await expect(
      studentPage.locator("text=Link de redefinição não encontrado ou inválido."),
    ).toBeVisible({ timeout: 10_000 });

    // 5. Abre /redefinir-senha com o token válido
    await studentPage.goto(`/redefinir-senha?token=${resetBody.token}`);
    await expect(studentPage.locator("#reset-password")).toBeVisible({ timeout: 10_000 });
    await expect(studentPage.locator('nav[aria-label="Navegação móvel principal"]')).toBeHidden();

    const hasOverflowReset = await studentPage.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(hasOverflowReset).toBe(false);

    // Preenche nova senha
    await studentPage.fill("#reset-password", "nova-senha-mobile-2026");
    await studentPage.fill("#reset-confirm-password", "nova-senha-mobile-2026");
    await Promise.all([
      studentPage.waitForResponse(
        (res) =>
          res.url().includes(`/api/v1/password-resets/${resetBody.token}`) &&
          res.request().method() === "PATCH" &&
          res.status() === 200,
      ),
      studentPage.click('button[type="submit"]'),
    ]);

    // Redireciona para /login?reset=success
    await studentPage.waitForURL(/\/login\?reset=success/, { timeout: 10_000 });
    await expect(studentPage.locator("text=Senha redefinida com sucesso")).toBeVisible();

    // 6. Loga com a nova senha
    await studentPage.fill("#login-email", uniqueEmail);
    await studentPage.fill("#login-password", "nova-senha-mobile-2026");
    await Promise.all([
      studentPage.waitForResponse(
        (res) => res.url().includes("/api/v1/sessions") && res.status() === 201,
      ),
      studentPage.click('button[type="submit"]'),
    ]);
    await studentPage.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15_000 });

    await context.close();
    await studentContext.close();
  });

  test("Fluxo Admin (Desktop): Gerar link de redefinição em /admin/invites e redefinir senha", async ({
    browser,
  }) => {
    const adminContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const adminPage = await adminContext.newPage();

    // 1. Login como Admin
    await adminPage.goto("/login");
    await adminPage.fill('input[type="email"]', ADMIN_EMAIL);
    await adminPage.fill('input[type="password"]', ADMIN_PASS);
    await Promise.all([
      adminPage.waitForResponse(
        (res) => res.url().includes("/api/v1/sessions") && res.status() === 201,
      ),
      adminPage.click('button[type="submit"]'),
    ]);
    await adminPage.waitForURL((url) => !url.pathname.includes("/login"));

    // 2. Cria um aluno de teste para resetar via UI admin
    const targetEmail = `reset-admin-${Date.now()}@aula.local`;
    const inviteRes = await adminPage.request.post("/api/v1/admin/invites", {
      data: { email: targetEmail, features: ["read:course"] },
    });
    expect(inviteRes.status()).toBe(201);
    const { token: inviteToken } = await inviteRes.json();

    const tempContext = await browser.newContext();
    const tempAcceptRes = await tempContext.request.patch(`/api/v1/invites/${inviteToken}`, {
      data: { display_name: "Aluno Reset Admin", password: "senha-antiga-123" },
    });
    expect(tempAcceptRes.status()).toBe(201);
    await tempContext.close();

    // 3. Acessa /admin/invites e gera o link de reset para esse aluno
    await adminPage.goto("/admin/invites");
    await expect(adminPage.locator(`text=${targetEmail}`)).toBeVisible({ timeout: 10_000 });

    adminPage.once("dialog", (dialog) => dialog.accept());

    const studentRow = adminPage
      .locator("div.rounded-xl", { hasText: targetEmail })
      .filter({ has: adminPage.locator('button:has-text("Resetar senha")') })
      .first();

    await Promise.all([
      adminPage.waitForResponse(
        (res) => res.url().includes("/password-reset") && res.status() === 201,
      ),
      studentRow.locator('button:has-text("Resetar senha")').click(),
    ]);

    const linkInput = adminPage.locator('input[aria-label="Link de redefinição de senha"]');
    await expect(linkInput).toBeVisible({ timeout: 5_000 });
    const resetUrl = await linkInput.inputValue();
    expect(resetUrl).toContain("/redefinir-senha?token=");

    // 4. Aluno abre o link gerado pelo Admin e redefine a senha
    const studentContext = await browser.newContext();
    const studentPage = await studentContext.newPage();
    await studentPage.goto(resetUrl);

    await expect(studentPage.locator("#reset-password")).toBeVisible({ timeout: 10_000 });
    await studentPage.fill("#reset-password", "nova-senha-admin-link");
    await studentPage.fill("#reset-confirm-password", "nova-senha-admin-link");

    await Promise.all([
      studentPage.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/password-resets/") &&
          res.request().method() === "PATCH" &&
          res.status() === 200,
      ),
      studentPage.click('button[type="submit"]'),
    ]);

    await studentPage.waitForURL(/\/login\?reset=success/, { timeout: 10_000 });

    // 5. Confirma login com a nova senha
    await studentPage.fill("#login-email", targetEmail);
    await studentPage.fill("#login-password", "nova-senha-admin-link");
    await Promise.all([
      studentPage.waitForResponse(
        (res) => res.url().includes("/api/v1/sessions") && res.status() === 201,
      ),
      studentPage.click('button[type="submit"]'),
    ]);
    await studentPage.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15_000 });

    await adminContext.close();
    await studentContext.close();
  });
});
