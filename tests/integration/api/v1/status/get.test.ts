import orchestrator from "@/tests/orchestrator";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
});

describe("GET /api/v1/status", () => {
  describe("Anonymous user", () => {
    test("Retrieving current system status", async () => {
      const response = await fetch("http://localhost:3000/api/v1/status");
      expect(response.status).toBe(200);

      const responseBody = await response.json();

      const parsedUpdatedAt = new Date(responseBody.updated_at).toISOString();
      expect(responseBody.updated_at).toEqual(parsedUpdatedAt);

      const database = responseBody.dependencies.database;
      expect(database.version).toBeDefined();
      expect(database.max_connections).toBeGreaterThan(0);
      // O pool mantém várias conexões e o pg_stat_activity conta todas as
      // conexões do banco, então o valor exato varia com o ambiente.
      expect(database.opened_connections).toBeGreaterThanOrEqual(1);
      expect(database.opened_connections).toBeLessThanOrEqual(database.max_connections);
    });
  });
});
