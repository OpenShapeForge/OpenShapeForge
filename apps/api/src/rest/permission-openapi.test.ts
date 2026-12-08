// SPDX-License-Identifier: BUSL-1.1
import { expect, test } from "bun:test";
import Fastify from "fastify";
import { applyTrustedContextHeaders } from "@openshapeforge/auth";
import { registerGeneratedRestRoutes, REST_OPENAPI_PATH } from "./generated-rest-routes.js";
import { endpointAllowed } from "../auth/api-key/restrictions.js";

test("the spec endpoint distinguishes missing, invalid, reader and writer credentials", async () => {
  const app = Fastify();
  const previous = process.env.OPENSHAPEFORGE_INTERNAL_CONTEXT_SECRET;
  const secret = crypto.randomUUID();
  process.env.OPENSHAPEFORGE_INTERNAL_CONTEXT_SECRET = secret;
  try {
    registerGeneratedRestRoutes(app);
    const read = async (role?: string) => {
      const headers = new Headers();
      if (role) applyTrustedContextHeaders(headers, {
        tenantId: "11111111-1111-4111-8111-111111111111",
        userId: "22222222-2222-4222-8222-222222222222", roles: [role], principalKind: "person",
      }, { secret });
      return app.inject({ url: REST_OPENAPI_PATH, headers: Object.fromEntries(headers) });
    };
    const path = "/api/rest/v1/relations";
    const anonymous = await read();
    expect(anonymous.statusCode).toBe(200);
    expect(anonymous.json().paths[path]).toBeUndefined();
    expect(anonymous.json().components.securitySchemes.bearerAuth).toBeDefined();
    expect(anonymous.headers["cache-control"]).toBe("private, no-store");
    expect(anonymous.headers.vary).toContain("Authorization");
    const refused = await app.inject({ url: REST_OPENAPI_PATH, headers: { authorization: "Bearer " } });
    expect(refused.statusCode).toBe(401);
    const writer = await read("Relations.All.ReadWrite");
    expect(writer.statusCode).toBe(200);
    expect(writer.json().paths[path]?.post).toBeDefined();
    const reader = await read("Relations.All.Read");
    expect(reader.statusCode).toBe(200);
    expect(reader.json().paths[path]?.get).toBeDefined();
    expect(reader.json().paths[path]?.post).toBeUndefined();
    expect((await read()).json().paths[path]).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env.OPENSHAPEFORGE_INTERNAL_CONTEXT_SECRET;
    else process.env.OPENSHAPEFORGE_INTERNAL_CONTEXT_SECRET = previous;
    await app.close();
  }
});

test("browser documentation intersects method and path grants, including explicitly permitted POSTs", () => {
  const endpoints = ["POST /api/items/one/approve", "GET /api/items/:id"];
  expect(endpointAllowed(endpoints, "POST /api/items/{id}/approve", true)).toBe(true);
  expect(endpointAllowed(endpoints, "GET /api/items/{id}", true)).toBe(true);
  expect(endpointAllowed(endpoints, "POST /api/items/{id}", true)).toBe(false);
  expect(endpointAllowed(endpoints, "POST /api/items/two/approve")).toBe(false);
});
