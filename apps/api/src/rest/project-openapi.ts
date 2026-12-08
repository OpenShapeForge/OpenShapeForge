// SPDX-License-Identifier: BUSL-1.1
type Operation = {
  "x-osf-operation-id"?: string;
  tags?: string[];
};
type Document = {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas?: Record<string, unknown>; securitySchemes?: Record<string, unknown> };
  tags?: { name: string }[];
};

const methods = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

type Visibility = (operationId: string, method: string, path: string) => boolean;

/** Cache by the actual set of visible methods, after fresh identity and policy resolution. */
export function createOpenApiProjection(document: Document) {
  const routes = Object.entries(document.paths).flatMap(([path, item]) =>
    Object.entries(item).flatMap(([method, value]) => {
      const id = methods.has(method) && (value as Operation)["x-osf-operation-id"];
      return id ? [{ id, method, path }] : [];
    }));
  const cache = new Map<string, Document>();
  return (visible: Visibility) => {
    const decisions = routes.map(route => visible(route.id, route.method, route.path));
    const key = decisions.map(allowed => allowed ? "1" : "0").join("");
    const cached = cache.get(key);
    if (cached) return cached;
    let index = 0;
    const projected = projectOpenApi(document, () => decisions[index++]!);
    if (cache.size >= 16) cache.delete(cache.keys().next().value!);
    cache.set(key, projected);
    return projected;
  };
}

export function projectOpenApi(
  document: Document,
  visible: (operationId: string, method: string, path: string) => boolean,
): Document {
  const paths: Document["paths"] = {};
  const tags = new Set<string>();
  for (const [path, item] of Object.entries(document.paths)) {
    const selected: Record<string, unknown> = {};
    let count = 0;
    for (const [key, value] of Object.entries(item)) {
      if (!methods.has(key)) {
        selected[key] = value;
        continue;
      }
      const operation = value as Operation;
      const id = operation["x-osf-operation-id"];
      if (!id || !visible(id, key, path)) continue;
      selected[key] = operation;
      count++;
      for (const tag of operation.tags ?? []) tags.add(tag);
    }
    if (count) paths[path] = selected;
  }

  const schemas = document.components.schemas ?? {};
  const retained = new Set<string>();
  function visit(value: unknown): void {
    if (!value || typeof value !== "object") return;
    for (const child of Object.values(value)) {
      if (typeof child === "string" && child.startsWith("#/components/schemas/")) {
        const name = child.slice("#/components/schemas/".length).split("/")[0]!.replaceAll("~1", "/").replaceAll("~0", "~");
        if (!retained.has(name) && Object.hasOwn(schemas, name)) {
          retained.add(name);
          visit(schemas[name]);
        }
      } else {
        visit(child);
      }
    }
  }
  const { schemas: _allSchemas, ...otherComponents } = document.components;
  visit(paths);
  visit(otherComponents);
  return {
    ...document, paths,
    components: { ...otherComponents, schemas: Object.fromEntries([...retained].map(name => [name, schemas[name]])) },
    ...(document.tags && { tags: document.tags.filter(tag => tags.has(tag.name)) }),
  };
}
