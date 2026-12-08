// SPDX-License-Identifier: BUSL-1.1
import { expect, test } from "bun:test";
import { createOpenApiProjection, projectOpenApi } from "./project-openapi.js";

test("projection keeps shared recursive schemas and authentication, removes hidden methods and orphaned types", () => {
  const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });
  const doc = {
    paths: {
      "/items": { parameters: [], get: { "x-osf-operation-id": "Item.list", tags: ["Items"], responses: { ok: ref("Item") } }, post: { "x-osf-operation-id": "Item.create", tags: ["Write"] } },
      "/other": { parameters: [], get: { operationId: "unknown" } },
    },
    components: { securitySchemes: { bearer: { type: "http" } }, schemas: { Item: ref("Child"), Child: ref("Item"), Hidden: {} } },
    tags: [{ name: "Items" }, { name: "Write" }],
  };
  const result = projectOpenApi(doc, id => id === "Item.list");
  expect(result.paths).toEqual({ "/items": { parameters: [], get: doc.paths["/items"].get } });
  expect(result.components).toEqual({ securitySchemes: doc.components.securitySchemes, schemas: { Item: ref("Child"), Child: ref("Item") } });
  expect(result.tags).toEqual([{ name: "Items" }]);
  expect(doc.paths["/items"].post).toBeDefined();
});


test("cache reuse follows effective route permissions across sessions", () => {
  const operation = { "x-osf-operation-id": "Item.get" };
  const project = createOpenApiProjection({
    paths: { "/items/{id}": { get: operation }, "/other/{id}": { get: operation } },
    components: {},
  });
  const first = project((_id, _method, path) => path.startsWith("/items/"));
  const other = project((_id, _method, path) => path.startsWith("/other/"));
  expect(Object.keys(first.paths)).toEqual(["/items/{id}"]);
  expect(Object.keys(other.paths)).toEqual(["/other/{id}"]);
  expect(project((_id, _method, path) => path === "/items/{id}")).toBe(first);
});
