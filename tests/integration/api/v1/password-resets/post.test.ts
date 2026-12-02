import orchestrator from "@/tests/orchestrator";

async function clearTestRateLimits() {
  const { default: getRedisClient } = await import("@/infra/redis");
  const redis = getRedisClient();
  const patterns = ["password-reset:*", "login:*"];

  for (const pattern of patterns) {
    const keys = await redis.keys(pattern);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  }
}

beforeAll(async () => {
  await orchestrator.waitForAllServices();
});

beforeEach(async () => {
  await orchestrator.clearDatabase();
  await clearTestRateLimits();
});

afterAll(async () => {
  await clearTestRateLimits();
  const { default: getRedisClient } = await import("@/infra/redis");
  await getRedisClient().quit();
});

describe("POST /api/v1/password-resets", () => {
  describe("Anonymous user", () => {
    test("Requesting password reset for existing user", async () => {
      const { default: User } = await import("@/models/user");
      await User.create({
        email: "esqueceu@teste.com",
        password: "senha-antiga-123",
        display_name: "Esquecido",
        features: ["read:course"],
      });

      const response = await fetch("http://localhost:3000/api/v1/password-resets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "esqueceu@teste.com",
        }),
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.message).toBeDefined();
      expect(body.token).toBeDefined();
    });

    test("Requesting password reset matches email case-insensitively", async () => {
      const { default: User } = await import("@/models/user");
      await User.create({
        email: "caixa@teste.com",
        password: "senha-antiga-123",
        display_name: "Caixa Alta",
        features: ["read:course"],
      });

      const response = await fetch("http://localhost:3000/api/v1/password-resets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "  Caixa@Teste.COM  ",
        }),
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.token).toBeDefined();
    });

    test("Generating a new reset token invalidates previous unused tokens", async () => {
      const { default: User } = await import("@/models/user");
      await User.create({
        email: "duplo@teste.com",
        password: "senha-antiga-123",
        display_name: "Duplo",
        features: ["read:course"],
      });

      const firstRes = await fetch("http://localhost:3000/api/v1/password-resets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "duplo@teste.com" }),
      });
      const { token: firstToken } = await firstRes.json();

      const secondRes = await fetch("http://localhost:3000/api/v1/password-resets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "duplo@teste.com" }),
      });
      const { token: secondToken } = await secondRes.json();

      expect(secondToken).toBeDefined();
      expect(secondToken).not.toBe(firstToken);

      const oldTokenCheck = await fetch(
        `http://localhost:3000/api/v1/password-resets/${firstToken}`,
      );
      expect(oldTokenCheck.status).toBe(410);

      const newTokenCheck = await fetch(
        `http://localhost:3000/api/v1/password-resets/${secondToken}`,
      );
      expect(newTokenCheck.status).toBe(200);
    });

    test("Requesting password reset for non-existent email does not reveal account existence", async () => {
      const response = await fetch("http://localhost:3000/api/v1/password-resets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "fantasma@teste.com",
        }),
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.message).toBeDefined();
      expect(body.token).toBeUndefined();
    });

    test("Requesting password reset with invalid email returns 400", async () => {
      const response = await fetch("http://localhost:3000/api/v1/password-resets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "email-invalido",
        }),
      });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.name).toBe("ValidationError");
    });

    test("Rate-limits repeated requests for the same email with 429", async () => {
      for (let i = 0; i < 3; i++) {
        const res = await fetch("http://localhost:3000/api/v1/password-resets", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": `10.0.0.${i + 1}`,
          },
          body: JSON.stringify({ email: "flood@teste.com" }),
        });
        expect(res.status).toBe(200);
      }

      const blockedRes = await fetch("http://localhost:3000/api/v1/password-resets", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "10.0.0.99",
        },
        body: JSON.stringify({ email: "flood@teste.com" }),
      });

      expect(blockedRes.status).toBe(429);
      const body = await blockedRes.json();
      expect(body.name).toBe("TooManyRequestsError");
    });
  });
});

describe("GET /api/v1/password-resets/[token]", () => {
  test("Returns valid status and masked email for valid token", async () => {
    const { default: User } = await import("@/models/user");
    await User.create({
      email: "aluno.valido@teste.com",
      password: "senha-antiga-123",
      display_name: "Aluno Válido",
      features: ["read:course"],
    });

    const resetReq = await fetch("http://localhost:3000/api/v1/password-resets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "aluno.valido@teste.com" }),
    });
    const { token } = await resetReq.json();

    const response = await fetch(`http://localhost:3000/api/v1/password-resets/${token}`);
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.valid).toBe(true);
    expect(body.masked_email).toBe("al***@teste.com");
    expect(body.expires_at).toBeDefined();
  });

  test("Rejects expired token with 400 ValidationError", async () => {
    const { default: User } = await import("@/models/user");
    const { default: database } = await import("@/infra/database");

    const user = await User.create({
      email: "expirado@teste.com",
      password: "senha-antiga-123",
      display_name: "Expirado",
      features: [],
    });

    const resetReq = await fetch("http://localhost:3000/api/v1/password-resets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "expirado@teste.com" }),
    });
    const { token } = await resetReq.json();

    await database.query(
      `UPDATE password_resets SET expires_at = now() - interval '1 minute' WHERE user_id = $1`,
      [user.id],
    );

    const response = await fetch(`http://localhost:3000/api/v1/password-resets/${token}`);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.name).toBe("ValidationError");
  });

  test("Rejects unknown token with 404 NotFoundError", async () => {
    const response = await fetch("http://localhost:3000/api/v1/password-resets/token-desconhecido");
    expect(response.status).toBe(404);
  });
});

describe("PATCH /api/v1/password-resets/[token]", () => {
  test("Successfully resets password, revokes active sessions, logs in with new password, and old password fails", async () => {
    const { default: User } = await import("@/models/user");
    await User.create({
      email: "alterar@teste.com",
      password: "senha-antiga-123",
      display_name: "Alterar Senha",
      features: ["read:course"],
    });

    // Cria uma sessão ativa antes da redefinição
    const initialLoginRes = await fetch("http://localhost:3000/api/v1/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "alterar@teste.com",
        password: "senha-antiga-123",
      }),
    });
    expect(initialLoginRes.status).toBe(201);
    const oldSessionCookie = (initialLoginRes.headers.get("set-cookie") || "").split(";")[0];

    // 1. Solicita redefinição
    const resetReqResponse = await fetch("http://localhost:3000/api/v1/password-resets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alterar@teste.com" }),
    });
    const { token } = await resetReqResponse.json();

    // 2. Redefine a senha com o token
    const patchResponse = await fetch(`http://localhost:3000/api/v1/password-resets/${token}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "senha-nova-999" }),
    });

    expect(patchResponse.status).toBe(200);
    const patchBody = await patchResponse.json();
    expect(patchBody.message).toContain("sucesso");

    // 2.1 Sessão antiga deve ter sido revogada
    const oldSessionUserRes = await fetch("http://localhost:3000/api/v1/user", {
      headers: { Cookie: oldSessionCookie },
    });
    expect(oldSessionUserRes.status).toBe(401);

    // 3. Tenta login com a senha ANTIGA (deve falhar)
    const oldLoginResponse = await fetch("http://localhost:3000/api/v1/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "alterar@teste.com",
        password: "senha-antiga-123",
      }),
    });
    expect(oldLoginResponse.status).toBe(401);

    // 4. Tenta login com a senha NOVA (deve funcionar)
    const newLoginResponse = await fetch("http://localhost:3000/api/v1/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "alterar@teste.com",
        password: "senha-nova-999",
      }),
    });
    expect(newLoginResponse.status).toBe(201);
  });

  test("Clears login rate-limit lock after password reset", async () => {
    const { default: User } = await import("@/models/user");
    await User.create({
      email: "bloqueado@teste.com",
      password: "senha-antiga-123",
      display_name: "Bloqueado",
      features: ["read:course"],
    });

    // Erra 5 vezes para acionar o bloqueio no Redis
    for (let i = 0; i < 5; i++) {
      await fetch("http://localhost:3000/api/v1/sessions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "192.168.10.50",
        },
        body: JSON.stringify({
          email: "bloqueado@teste.com",
          password: "senha-errada",
        }),
      });
    }

    const blockedLogin = await fetch("http://localhost:3000/api/v1/sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "192.168.10.50",
      },
      body: JSON.stringify({
        email: "bloqueado@teste.com",
        password: "senha-antiga-123",
      }),
    });
    expect(blockedLogin.status).toBe(429);

    // Solicita e conclui o reset a partir do mesmo IP
    const resetReq = await fetch("http://localhost:3000/api/v1/password-resets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "bloqueado@teste.com" }),
    });
    const { token } = await resetReq.json();

    const patchRes = await fetch(`http://localhost:3000/api/v1/password-resets/${token}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "192.168.10.50",
      },
      body: JSON.stringify({ password: "nova-senha-desbloqueada" }),
    });
    expect(patchRes.status).toBe(200);

    // Login imediato com a nova senha deve funcionar sem 429
    const unlockedLogin = await fetch("http://localhost:3000/api/v1/sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "192.168.10.50",
      },
      body: JSON.stringify({
        email: "bloqueado@teste.com",
        password: "nova-senha-desbloqueada",
      }),
    });
    expect(unlockedLogin.status).toBe(201);
  });

  test("Rejects already-used token with 410 Gone", async () => {
    const { default: User } = await import("@/models/user");
    await User.create({
      email: "reuso@teste.com",
      password: "senha-inicial-123",
      display_name: "Reuso",
      features: [],
    });

    const resetReqResponse = await fetch("http://localhost:3000/api/v1/password-resets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "reuso@teste.com" }),
    });
    const { token } = await resetReqResponse.json();

    // Usa na primeira vez
    await fetch(`http://localhost:3000/api/v1/password-resets/${token}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "senha-nova-1234" }),
    });

    // Tenta reusar o mesmo token
    const reattemptResponse = await fetch(`http://localhost:3000/api/v1/password-resets/${token}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "outra-senha-9999" }),
    });

    expect(reattemptResponse.status).toBe(410);
    const body = await reattemptResponse.json();
    expect(body.name).toBe("GoneError");
  });

  test("Rejects invalid token with 404 NotFound", async () => {
    const response = await fetch("http://localhost:3000/api/v1/password-resets/token-inexistente", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "senha-qualquer-12" }),
    });

    expect(response.status).toBe(404);
  });
});

describe("POST /api/v1/admin/users/[id]/password-reset", () => {
  test("Anonymous user receives 401 Unauthorized", async () => {
    const response = await fetch(
      "http://localhost:3000/api/v1/admin/users/00000000-0000-0000-0000-000000000000/password-reset",
      { method: "POST" },
    );

    expect(response.status).toBe(401);
  });

  test("Student without create:invite feature receives 403 Forbidden", async () => {
    const { default: User } = await import("@/models/user");
    const student = await User.create({
      email: "estudante@teste.com",
      password: "senha-aluno-123",
      display_name: "Estudante",
      features: ["read:course"],
    });

    const loginRes = await fetch("http://localhost:3000/api/v1/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "estudante@teste.com",
        password: "senha-aluno-123",
      }),
    });
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];

    const response = await fetch(
      `http://localhost:3000/api/v1/admin/users/${student.id}/password-reset`,
      {
        method: "POST",
        headers: { Cookie: cookie },
      },
    );

    expect(response.status).toBe(403);
  });

  test("Admin generates usable password reset link for student", async () => {
    const { default: User } = await import("@/models/user");
    await User.create({
      email: "admin-reset@teste.com",
      password: "senha-admin-123",
      display_name: "Admin",
      features: ["create:invite"],
    });

    const student = await User.create({
      email: "alvo-admin@teste.com",
      password: "senha-antiga-123",
      display_name: "Alvo Admin",
      features: ["read:course"],
    });

    const loginRes = await fetch("http://localhost:3000/api/v1/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "admin-reset@teste.com",
        password: "senha-admin-123",
      }),
    });
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];

    const invalidIdRes = await fetch(
      "http://localhost:3000/api/v1/admin/users/nao-e-uuid/password-reset",
      {
        method: "POST",
        headers: { Cookie: cookie },
      },
    );
    expect(invalidIdRes.status).toBe(400);

    const notFoundRes = await fetch(
      "http://localhost:3000/api/v1/admin/users/00000000-0000-0000-0000-000000000000/password-reset",
      {
        method: "POST",
        headers: { Cookie: cookie },
      },
    );
    expect(notFoundRes.status).toBe(404);

    const createRes = await fetch(
      `http://localhost:3000/api/v1/admin/users/${student.id}/password-reset`,
      {
        method: "POST",
        headers: { Cookie: cookie },
      },
    );
    expect(createRes.status).toBe(201);

    const createBody = await createRes.json();
    expect(createBody.token).toBeDefined();
    expect(createBody.expires_at).toBeDefined();
    expect(createBody.user.email).toBe("alvo-admin@teste.com");

    // O token gerado pelo Admin funciona normalmente no fluxo público
    const patchRes = await fetch(
      `http://localhost:3000/api/v1/password-resets/${createBody.token}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "senha-via-admin-2026" }),
      },
    );
    expect(patchRes.status).toBe(200);

    const loginNewRes = await fetch("http://localhost:3000/api/v1/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "alvo-admin@teste.com",
        password: "senha-via-admin-2026",
      }),
    });
    expect(loginNewRes.status).toBe(201);
  });
});
