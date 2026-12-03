import orchestrator from "@/tests/orchestrator";

const BASE_URL = "http://localhost:3000";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
});

beforeEach(async () => {
  await orchestrator.clearDatabase();
});

async function createUserAndLogin(
  email: string,
  features: string[],
  password = "senha-segura-123",
) {
  const { default: User } = await import("@/models/user");
  const user = await User.create({
    email,
    password,
    display_name: `Usuário ${email}`,
    features,
  });

  const loginResponse = await fetch(`${BASE_URL}/api/v1/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  const cookie = (loginResponse.headers.get("set-cookie") || "").split(";")[0];
  return { user, cookie };
}

function patchAdmin(userId: string, body: unknown, cookie?: string) {
  return fetch(`${BASE_URL}/api/v1/admin/users/${userId}/admin`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("PATCH /api/v1/admin/users/[id]/admin", () => {
  test("Anonymous user receives 401", async () => {
    const response = await patchAdmin("00000000-0000-4000-8000-000000000000", {
      is_admin: true,
    });

    expect(response.status).toBe(401);
    expect((await response.json()).name).toBe("UnauthorizedError");
  });

  test("Student without admin permission receives 403", async () => {
    const { cookie } = await createUserAndLogin("aluno@teste.com", ["read:course", "create:note"]);
    const { user: target } = await createUserAndLogin("alvo@teste.com", ["read:course"]);

    const response = await patchAdmin(target.id, { is_admin: true }, cookie);

    expect(response.status).toBe(403);
    expect((await response.json()).name).toBe("ForbiddenError");
  });

  test("Admin promotes a student, preserving existing features", async () => {
    const { cookie } = await createUserAndLogin("admin@teste.com", [
      "create:invite",
      "read:course",
    ]);
    const { user: target } = await createUserAndLogin("aluno@teste.com", [
      "read:course",
      "create:note",
      "create:answer",
    ]);

    const response = await patchAdmin(target.id, { is_admin: true }, cookie);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.is_admin).toBe(true);
    expect(body.features).toEqual(
      expect.arrayContaining([
        "read:course",
        "create:note",
        "create:answer",
        "create:course",
        "create:invite",
        "read:course:all",
        "update:enrollment",
      ]),
    );

    const { default: User } = await import("@/models/user");
    const persisted = await User.findById(target.id);
    expect(persisted?.features).toEqual(expect.arrayContaining(["create:invite"]));
  });

  test("Admin demotes another admin, keeping student features", async () => {
    const { cookie } = await createUserAndLogin("admin@teste.com", ["create:invite"]);
    const { user: target } = await createUserAndLogin("outro.admin@teste.com", [
      "read:course",
      "create:course",
      "create:invite",
      "read:course:all",
      "update:enrollment",
    ]);

    const response = await patchAdmin(target.id, { is_admin: false }, cookie);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.is_admin).toBe(false);
    expect(body.features).toEqual(["read:course"]);
  });

  test("Admin cannot remove their own admin access", async () => {
    const { user: admin, cookie } = await createUserAndLogin("admin@teste.com", ["create:invite"]);

    const response = await patchAdmin(admin.id, { is_admin: false }, cookie);

    expect(response.status).toBe(403);
    expect((await response.json()).name).toBe("ForbiddenError");

    const { default: User } = await import("@/models/user");
    const persisted = await User.findById(admin.id);
    expect(persisted?.features).toContain("create:invite");
  });

  test("Rejects invalid payloads", async () => {
    const { cookie } = await createUserAndLogin("admin@teste.com", ["create:invite"]);
    const { user: target } = await createUserAndLogin("aluno@teste.com", ["read:course"]);

    const response = await patchAdmin(target.id, {}, cookie);

    expect(response.status).toBe(400);
    expect((await response.json()).name).toBe("ValidationError");
  });

  test("Returns 404 for an unknown user", async () => {
    const { cookie } = await createUserAndLogin("admin@teste.com", ["create:invite"]);

    const response = await patchAdmin(
      "00000000-0000-4000-8000-000000000000",
      { is_admin: true },
      cookie,
    );

    expect(response.status).toBe(404);
    expect((await response.json()).name).toBe("NotFoundError");
  });
});
