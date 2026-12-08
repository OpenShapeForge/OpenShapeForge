// SPDX-License-Identifier: BUSL-1.1
/**
 * Generated REST routes — the REST counterpart of generated-entity-schema.ts.
 *
 * Manifest-driven: every generated-CRUD table whose entity opted in via the
 * authoring `rest:` block (source.rest in manifest.json) gets Fastify routes
 * under /api/rest/v1/{basePath}. Handlers reuse the exact same building
 * blocks as the GraphQL resolvers:
 *   - resolveSessionContext() for bearer/trusted-context authentication,
 *   - the generated CRUD service layer (get/list/create/update/delete),
 *     which applies tenant scoping and RLS via withDbSession(),
 *   - canonical Operation failures, translated to HTTP by toHttpError().
 *
 * Rows come back from the CRUD layer as to_jsonb() objects keyed by
 * snake_case column names; responses are serialized through the same
 * sourceField/camelCase mapping the GraphQL object resolvers use, so both
 * APIs present identical field names.
 */
import { extensibleEntityOf } from "../operations/entity/extensions/store.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { isOperationAccepted, OperationFailure } from "@openshapeforge/operations";
import { API_BUILD_IDENTITY } from "../config/build-identity.js";
import openApiSpec from "../generated/rest/openapi.json" with { type: "json" };
import { DECIMAL_PATTERN, INTEGER_TEXT_PATTERN } from "@openshapeforge/operations";

const DECIMAL = new RegExp(DECIMAL_PATTERN);
const INTEGER_TEXT = new RegExp(INTEGER_TEXT_PATTERN);
import { resolveSessionContext } from "../auth/identity.js";
import type { TrustedSessionContext } from "../auth/trusted-context.js";
import type { OpenShapeForgeDatabase } from "../db/connection.js";
import type { DbSessionInput } from "../db/session.js";
import { collectionManagedFields, collectionMutationError, withoutCollectionInputs } from "../operations/entity/collection-policy.js";
import {
  entityOperationRef,
  entityOperationContract,
  executeEntityOperation,
  fieldNameForColumn,
  getGeneratedCrudTables,
  isGeneratedCrudOperationEnabled,
  invalidMutationControlTypeFailure,
  isCallerWritableColumn,
  isOperationWrittenColumn,
  operationWrittenRefusal,
} from "../operations/entity/index.js";
import { headersFromFastify } from "../http/headers.js";
import { pluginEntityTransportInput } from "../operations/entity/transport-input.js";
import { HttpError, toHttpError } from "./http-error.js";
import { serializeGeneratedRestRow } from "./serialize-generated-row.js";

import { getEntityOperationContracts } from "../operations/entity/runtime.js";
import { listOperationContracts, operationAuthorizationAllowsOffer } from "../operations/runtime.js";
import { sessionMayInvoke } from "../operations/entity/catalog.js";
import { createOpenApiProjection } from "./project-openapi.js";
import { endpointAllowed } from "../auth/api-key/restrictions.js";
import { registerRestDocs } from "./rest-docs.js";
// Re-exported so existing import sites keep working.
export { REST_MOUNT_PATH, REST_OPENAPI_PATH } from "./rest-paths.js";
import { REST_MOUNT_PATH, REST_OPENAPI_PATH } from "./rest-paths.js";

type GeneratedTable = ReturnType<typeof getGeneratedCrudTables>[number];
type GeneratedColumn = GeneratedTable["columns"][number];
type RestMetadata = NonNullable<NonNullable<GeneratedTable["source"]>["rest"]>;

const RESERVED_LIST_PARAMS = new Set([
  "referenceLabels",
  "filter",
  "first",
  "after",
  "sortField",
  "sortDirection",
]);

const MUTATION_CONTROL_FIELDS = new Set([
  "blueprintId",
  "blueprintBindings",
  "relatedChanges",
  // The field-binding controls: what to bind to a variable, and what to
  // freeze back into a literal. Controls, not values — the bindings map is
  // server-owned and is written only from what the runtime resolved.
  "bindings",
  "unbind",
  "expectedVersion",
  "leaseToken",
  "confirmed",
  "confirmationToken",
  "confirmationAnswer",
]);

type MutationControlField =
  | "blueprintId"
  | "blueprintBindings"
  | "relatedChanges"
  | "bindings"
  | "unbind"
  | "expectedVersion"
  | "leaseToken"
  | "confirmed"
  | "confirmationToken"
  | "confirmationAnswer";

type MutationControlValue =
  | string
  | boolean
  | readonly unknown[]
  | Record<string, unknown>;

function expectedMutationControlType(
  field: MutationControlField,
): "string" | "boolean" | "object" | "array" {
  if (field === "blueprintBindings" || field === "bindings") return "object";
  if (field === "unbind" || field === "relatedChanges") return "array";
  return field === "confirmed" ? "boolean" : "string";
}

function mutationControlTypeMatches(expected: ReturnType<typeof expectedMutationControlType>, value: unknown): boolean {
  if (expected === "array") return Array.isArray(value);
  if (expected === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  return typeof value === expected;
}

function splitMutationBody(body: unknown): {
  valuesBody: unknown;
  controls: Record<string, MutationControlValue>;
} {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { valuesBody: body, controls: {} };
  }
  const entries = Object.entries(body as Record<string, unknown>);
  for (const [key, value] of entries) {
    if (!MUTATION_CONTROL_FIELDS.has(key)) continue;
    const field = key as MutationControlField;
    const expectedType = expectedMutationControlType(field);
    if (!mutationControlTypeMatches(expectedType, value)) {
      if (field === "blueprintId") throw new HttpError(400, "BAD_USER_INPUT", "blueprintId must be a string.");
      if (field === "blueprintBindings") throw new HttpError(400, "BAD_USER_INPUT", "blueprintBindings must be an object.");
      if (field === "bindings") throw new HttpError(400, "BAD_USER_INPUT", "bindings must be an object of field bindings.");
      if (field === "relatedChanges") throw new HttpError(400, "BAD_USER_INPUT", "relatedChanges must be an array.");
      if (field === "unbind") throw new HttpError(400, "BAD_USER_INPUT", "unbind must be an array of field names.");
      throw invalidMutationControlTypeFailure(field as "expectedVersion" | "leaseToken" | "confirmed" | "confirmationToken" | "confirmationAnswer", expectedType as "string" | "boolean");
    }
  }
  const controls = Object.fromEntries(
    entries.filter(
      ([key, value]) =>
        MUTATION_CONTROL_FIELDS.has(key) &&
        mutationControlTypeMatches(expectedMutationControlType(key as MutationControlField), value),
    ),
  ) as Record<string, MutationControlValue>;
  const valuesBody = Object.fromEntries(
    entries.filter(([key]) => !MUTATION_CONTROL_FIELDS.has(key)),
  );
  return { valuesBody, controls };
}

/**
 * REST bodies are stricter than GraphQL parity: unknown keys are rejected
 * with 400 instead of being silently dropped by normalizeWritableValues —
 * a typo'd field name in a JSON body would otherwise appear to succeed.
 *
 * The writable set comes from the CRUD layer's caller predicate rather than a
 * local copy, so REST preserves immutable-field asymmetry and never accepts
 * the secure elicitation target.
 */
function assertWritableBody(
  table: GeneratedTable,
  body: unknown,
  operation: "create" | "update",
): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "BAD_USER_INPUT", "Request body must be a JSON object.");
  }
  const unsupported = collectionMutationError(table, operation, getGeneratedCrudTables(), body as Record<string, unknown>);
  if (unsupported) throw new HttpError(400, unsupported.code, unsupported.message);
  const writable = new Set(
    table.columns
      .filter((column) => isCallerWritableColumn(table, column, operation))
      .map(fieldNameForColumn),
  );
  // Tenant fields travel as one `extensions` object, validated per key by
  // the runtime against this tenant's definitions (operations/entity/extensions).
  if (extensibleEntityOf(table)) writable.add("extensions");
  // A field written only by an operation gets its own message: "unknown field"
  // would send the caller looking for a typo, when the field exists and the
  // answer is to call the operation that guards it.
  const operationWritten = new Map(
    table.columns
      .filter(isOperationWrittenColumn)
      .map((column) => [fieldNameForColumn(column), column.writtenBy!] as const),
  );
  for (const key of Object.keys(body)) {
    if (!writable.has(key)) {
      const writers = operationWritten.get(key);
      throw new HttpError(
        400,
        "BAD_USER_INPUT",
        writers
          ? operationWrittenRefusal(key, writers)
          : `Unknown or read-only field "${key}" in request body.`,
      );
    }
  }
  return body as Record<string, unknown>;
}

/**
 * Query-parameter values arrive as strings; coerce them to the column's
 * scalar type before they reach the CRUD filter layer so `?isActive=true`
 * and `?position=2` behave like their typed GraphQL filter equivalents.
 */
function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const parsed = match ? new Date(`${value}T00:00:00.000Z`) : undefined;
  return Boolean(
    match && parsed &&
    parsed.getUTCFullYear() === Number(match[1]) &&
    parsed.getUTCMonth() + 1 === Number(match[2]) &&
    parsed.getUTCDate() === Number(match[3]),
  );
}

function coerceFilterValue(column: GeneratedColumn, raw: string): unknown {
  switch (column.type) {
    case "uuid": {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
        return raw;
      }
      throw new HttpError(
        400,
        "BAD_USER_INPUT",
        `Filter field ${fieldNameForColumn(column)} expects a UUID.`,
      );
    }
    case "date": {
      if (isCalendarDate(raw)) {
        return raw;
      }
      throw new HttpError(
        400,
        "BAD_USER_INPUT",
        `Filter field ${fieldNameForColumn(column)} expects a date in YYYY-MM-DD format.`,
      );
    }
    case "timestamptz": {
      const rfc3339 = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;
      const match = rfc3339.exec(raw);
      if (
        match &&
        isCalendarDate(match[1]!) &&
        Number(match[2]) <= 23 &&
        Number(match[3]) <= 59 &&
        Number(match[4]) <= 59 &&
        Number(match[5] ?? 0) <= 23 &&
        Number(match[6] ?? 0) <= 59 &&
        Number.isFinite(Date.parse(raw))
      ) {
        return raw;
      }
      throw new HttpError(
        400,
        "BAD_USER_INPUT",
        `Filter field ${fieldNameForColumn(column)} expects an RFC 3339 date-time.`,
      );
    }
    case "boolean": {
      if (raw === "true") return true;
      if (raw === "false") return false;
      throw new HttpError(
        400,
        "BAD_USER_INPUT",
        `Filter field ${fieldNameForColumn(column)} expects "true" or "false".`,
      );
    }
    case "integer": {
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isInteger(parsed) || String(parsed) !== raw.trim()) {
        throw new HttpError(
          400,
          "BAD_USER_INPUT",
          `Filter field ${fieldNameForColumn(column)} expects an integer.`,
        );
      }
      return parsed;
    }
    // A bigint or numeric filter value stays the decimal text the column
    // holds: comparing as text in the database is exact, a JS number is not.
    case "bigint": {
      if (!INTEGER_TEXT.test(raw.trim())) {
        throw new HttpError(
          400,
          "BAD_USER_INPUT",
          `Filter field ${fieldNameForColumn(column)} expects an integer.`,
        );
      }
      return raw.trim();
    }
    case "numeric": {
      if (!DECIMAL.test(raw.trim())) {
        throw new HttpError(
          400,
          "BAD_USER_INPUT",
          `Filter field ${fieldNameForColumn(column)} expects a decimal number.`,
        );
      }
      return raw.trim();
    }
    default:
      return raw;
  }
}

function buildListInput(table: GeneratedTable, query: Record<string, unknown>) {
  const columnsByField = new Map(
    table.columns.map((column) => [fieldNameForColumn(column), column]),
  );
  let filter: Record<string, unknown> = {};
  if (query.filter !== undefined) {
    try {
      if (typeof query.filter !== "string" || query.filter.length > 20000) throw new Error();
      const parsed = JSON.parse(query.filter);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      filter = parsed;
    } catch { throw new HttpError(400,"BAD_USER_INPUT","Query parameter filter expects a JSON object."); }
  }
  for (const [key, value] of Object.entries(query)) {
    if (RESERVED_LIST_PARAMS.has(key) || value === undefined) {
      continue;
    }
    // A param named `<field>In` (where <field> is a real entity field and
    // `<field>In` itself is not one) is an explicit IN filter — the same
    // convention the GraphQL filter inputs expose. Without this, a single
    // `?statusIn=x` would reach the CRUD layer as a scalar and be silently
    // dropped, and a repeated one would double-suffix into `statusInIn`.
    const directColumn = columnsByField.get(key);
    const stemColumn =
      !directColumn && key.endsWith("In")
        ? columnsByField.get(key.slice(0, -2))
        : undefined;
    const column = directColumn ?? stemColumn;
    const values = Array.isArray(value) ? value : [value];
    const coerced = values.map((item) =>
      column ? coerceFilterValue(column, String(item)) : String(item),
    );
    // Unknown fields pass through verbatim so buildFilterConditions rejects
    // them with the same BAD_USER_INPUT error GraphQL callers get.
    if (stemColumn) {
      filter[key] = coerced;
    } else if (coerced.length > 1) {
      // Repeated plain parameters use the CRUD layer's `<field>In` convention.
      filter[`${key}In`] = coerced;
    } else {
      filter[key] = coerced[0];
    }
  }

  const first = query.first === undefined ? undefined : Number(query.first);
  if (first !== undefined && !Number.isInteger(first)) {
    throw new HttpError(400, "BAD_USER_INPUT", "Query parameter first expects an integer.");
  }
  const sortField = typeof query.sortField === "string" ? query.sortField : undefined;
  const sortDirection =
    typeof query.sortDirection === "string" ? query.sortDirection : undefined;

  return {
    ...(first === undefined ? {} : { limit: first }),
    ...(typeof query.after === "string" ? { cursor: query.after } : {}),
    ...(Object.keys(filter).length > 0 ? { filter } : {}),
    ...(sortField || sortDirection
      ? { sort: { field: sortField ?? null, direction: sortDirection ?? null } }
      : {}),
  };
}

type RestRequestContext = {
  db: OpenShapeForgeDatabase;
  session: DbSessionInput;
};

/** Keep all verified session metadata available to canonical entity controls. */
export function generatedRestSession(
  resolved: TrustedSessionContext,
): DbSessionInput {
  return { ...resolved };
}

function restReferenceLabels(value: unknown): true | string[] | undefined {
  if (value === undefined || value === "false") return undefined;
  if (value === "true") return true;
  if (typeof value !== "string" || !/^[A-Za-z_][\w]*(,[A-Za-z_][\w]*)*$/.test(value)) {
    throw new HttpError(400, "BAD_USER_INPUT", "referenceLabels must be true or a comma-separated list of fields.");
  }
  return value.split(",");
}

export function registerGeneratedRestRoutes(
  app: FastifyInstance,
  options: { db?: OpenShapeForgeDatabase | undefined } = {},
): void {
  const restTables = getGeneratedCrudTables().filter(
    (table): table is GeneratedTable & { source: { rest: RestMetadata } } =>
      table.source?.rest !== undefined,
  );

  // The generated spec is a build artifact of the same manifest that drives
  // these routes; apply structural adjustments once before projecting per request.
  const projectedSpec = structuredClone(openApiSpec);
  projectedSpec.info.version = API_BUILD_IDENTITY.version;
  const schemas = projectedSpec.components.schemas as Record<string, Record<string, unknown>>;
  for (const table of getGeneratedCrudTables()) {
    const typeName = table.source?.graphql?.typeName;
    if (!typeName) continue;
    const managed = collectionManagedFields(table, getGeneratedCrudTables());
    for (const name of [`${typeName}Input`, `${typeName}UpdateInput`]) {
      if (schemas[name]) schemas[name] = withoutCollectionInputs(schemas[name], managed);
    }
    if (table.source?.rest && isGeneratedCrudOperationEnabled(table, "create") &&
      collectionMutationError(table, "create", getGeneratedCrudTables()) &&
      entityOperationContract(entityOperationRef(table, "create").id).implementation?.type !== "plugin") {
      const paths = projectedSpec.paths as Record<string, Record<string, unknown>>;
      const path = paths[`${REST_MOUNT_PATH}/${table.source.rest.basePath}`];
      if (path) delete path.post;
    }
  }
  const entities = new Map(getEntityOperationContracts().map(operation => [operation.id, operation]));
  const plugins = new Map(listOperationContracts().map(operation => [operation.key, operation]));
  const tables = new Map(restTables.map(table => [table.source.authoringEntityName, table]));
  const project = createOpenApiProjection(projectedSpec);
  const publicDocument = project(id => plugins.get(id)?.auth.mode === "public");
  app.get(REST_OPENAPI_PATH, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store").header("Vary", "Authorization");
    const headers = headersFromFastify(request.headers);
    if (!headers.has("authorization") && !headers.has("x-openshapeforge-context-signature")) return publicDocument;
    try {
      if (headers.has("authorization") && !/^Bearer [^\s]+$/i.test(headers.get("authorization") ?? "")) {
        throw new HttpError(401, "UNAUTHENTICATED", "Invalid bearer credential.");
      }
      const session = await resolveSessionContext(headers, { db: options.db, mcpAppResource: true });
      if (!session.tenantId || !session.userId) throw new HttpError(401, "UNAUTHENTICATED", "Invalid credential.");
      return project((id, method, path) => {
        const endpoints = session.appPrincipal?.browserEndpoints;
        if (endpoints && !endpointAllowed(endpoints, method.toUpperCase() + " " + path, true)) return false;
        const plugin = plugins.get(id);
        if (plugin) return plugin.auth.mode === "custom" || plugin.auth.mode === "capability" || operationAuthorizationAllowsOffer(plugin, session);
        const entity = entities.get(id);
        return !!entity && !entity.withheld && sessionMayInvoke(tables.get(entity.entityName), entity.intent, session);
      });
    } catch (error) {
      const { status, body } = toHttpError(error);
      return reply.status(status).send(body);
    }
  });

  registerRestDocs(app, projectedSpec);

  if (restTables.length === 0) {
    return;
  }

  // Mirrors requireGeneratedDb() in generated-entity-schema.ts.
  async function requireRestContext(request: FastifyRequest): Promise<RestRequestContext> {
    const resolved = await resolveSessionContext(headersFromFastify(request.headers), { db: options.db, mcpAppResource: true });
    if (!resolved.tenantId || !resolved.userId) {
      throw new HttpError(
        401,
        "UNAUTHENTICATED",
        "Generated entity access requires an authenticated session.",
      );
    }
    if (!options.db) {
      throw new HttpError(
        503,
        "DATABASE_NOT_CONFIGURED",
        "Database is not configured for generated entity access.",
      );
    }
    return {
      db: options.db,
      session: generatedRestSession(resolved),
    };
  }

  // Encapsulated plugin scope: createApiApp() replaces the global JSON parser
  // with a raw-buffer passthrough for GraphQL Yoga, so REST routes install
  // their own strict JSON parser and error shape without affecting the rest
  // of the app.
  void app.register(async (instance) => {
    instance.removeContentTypeParser("application/json");
    instance.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_request, body, done) => {
        if (body === "" || body === undefined) {
          done(null, undefined);
          return;
        }
        try {
          done(null, JSON.parse(body as string));
        } catch {
          done(new HttpError(400, "BAD_USER_INPUT", "Request body is not valid JSON."), undefined);
        }
      },
    );

    instance.setErrorHandler((error, _request, reply) => {
      const { status, body } = toHttpError(error);
      if (status >= 500) {
        instance.log.error({ err: error }, "Generated REST route failed.");
      }
      void reply.status(status).send(body);
    });

    for (const table of restTables) {
      const rest = table.source.rest;
      const base = `${REST_MOUNT_PATH}/${rest.basePath}`;
      const offerIntents = (Object.entries(rest.operations) as Array<[
        "list" | "get" | "create" | "update" | "delete",
        boolean,
      ]>)
        .filter(([, enabled]) => enabled)
        .map(([intent]) => intent);

      if (rest.operations.list) {
        instance.get(base, async (request, reply) => {
          const context = await requireRestContext(request);
          const query = (request.query ?? {}) as Record<string, unknown>;
          // The REST list body always carries totalCount, so REST always pays
          // for the count pass — unlike GraphQL, where the client selects it
          // (#17). A REST opt-out would be a query-parameter contract change.
          const operationResult = await executeEntityOperation(context.db, context.session, {
            operation: entityOperationRef(table, "list"),
            offerIntents,
            input: {
              referenceLabels: restReferenceLabels(query.referenceLabels),
              ...buildListInput(table, query),
              includeTotalCount: true,
            },
          });
          if (operationResult.intent !== "list") throw new Error("Unexpected entity result.");
          if ("error" in operationResult) throw new OperationFailure(operationResult.error);
          const result = operationResult.data;
          return reply.send({
            data: {
              items: result.items.map((item) => ({
                data: serializeGeneratedRestRow(table, item.data),
                operations: item.operations,
                ...(item.references ? { references: item.references } : {}),
              })),
              totalCount: result.totalCount,
              nextCursor: result.nextCursor,
            },
            operations: operationResult.operations,
          });
        });
      }

      if (rest.operations.get) {
        instance.get(`${base}/:id`, async (request, reply) => {
          const context = await requireRestContext(request);
          const { id } = request.params as { id: string };
          const result = await executeEntityOperation(context.db, context.session, {
            operation: entityOperationRef(table, "get"),
            offerIntents,
            input: { id, referenceLabels: restReferenceLabels((request.query as Record<string, unknown>).referenceLabels) },
          });
          if (result.intent !== "get") throw new Error("Unexpected entity result.");
          if ("error" in result) throw new OperationFailure(result.error);
          const row = result.data;
          if (!row) {
            throw new HttpError(404, "NOT_FOUND", "Resource not found.");
          }
          return reply.send({
            data: serializeGeneratedRestRow(table, row),
            operations: result.operations,
            ...(result.references ? { references: result.references } : {}),
          });
        });
      }

      if (rest.operations.create) {
        const operation = entityOperationContract(entityOperationRef(table, "create").id);
        const projection = operation.implementation?.type === "plugin" ? operation.interfaces?.rest : undefined;
        const path = projection && projection.path ? projection.path : base;
        instance.post(path, async (request, reply) => {
          const context = await requireRestContext(request);
          const { valuesBody, controls } = splitMutationBody(request.body ?? {});
          const input = operation.implementation?.type === "plugin"
            ? pluginEntityTransportInput(operation, request.body ?? {}, undefined,
                typeof request.headers["idempotency-key"] === "string" ? request.headers["idempotency-key"] : undefined)
            : { values: assertWritableBody(table, valuesBody, "create"), ...controls };
          const result = await executeEntityOperation(context.db, context.session, {
            operation: entityOperationRef(table, "create"),
            offerIntents,
            input,
          });
          if (result.intent !== "create") throw new Error("Unexpected entity result.");
          if ("error" in result) throw new OperationFailure(result.error);
          const row = result.data;
          if (!row) throw new Error("Create operation returned no record.");
          return reply.status(projection && projection.response?.status ? projection.response.status : 201).send({
            data: serializeGeneratedRestRow(table, row),
            operations: result.operations,
          });
        });
      }

      if (rest.operations.update) {
        const operation = entityOperationContract(entityOperationRef(table, "update").id);
        const projection = operation.implementation?.type === "plugin" ? operation.interfaces?.rest : undefined;
        const path = projection && projection.path ? projection.path : `${base}/:id`;
        const method = projection && projection.method === "PUT" ? "PUT" : "PATCH";
        instance.route({ method, url: path, handler: async (request, reply) => {
          const context = await requireRestContext(request);
          const targetField = operation.target?.scope === "record" ? operation.target.inputField : "id";
          const params = request.params as Record<string, string>;
          const id = params[targetField] ?? params.id;
          if (!id) throw new HttpError(400, "BAD_USER_INPUT", "The record identifier is missing.");
          const { valuesBody, controls } = splitMutationBody(request.body ?? {});
          const input = operation.implementation?.type === "plugin"
            ? pluginEntityTransportInput(operation, request.body ?? {}, id,
                typeof request.headers["idempotency-key"] === "string" ? request.headers["idempotency-key"] : undefined)
            : { id, values: assertWritableBody(table, valuesBody, "update"), ...controls };
          if (Object.hasOwn(controls, "blueprintId")) throw new HttpError(400, "BAD_USER_INPUT", "blueprintId is only supported when creating a record.");
          const result = await executeEntityOperation(context.db, context.session, {
            operation: entityOperationRef(table, "update"),
            offerIntents,
            input,
          });
          if (result.intent !== "update") throw new Error("Unexpected entity result.");
          if ("error" in result) throw new OperationFailure(result.error);
          // Taken over by an operation override: the change has not happened
          // yet, so this is neither the updated record nor a 404.
          if (isOperationAccepted(result)) {
            return reply.status(202).send({ accepted: result.accepted, operations: result.operations });
          }
          const row = result.data;
          if (!row) {
            throw new HttpError(404, "NOT_FOUND", "Resource not found.");
          }
          return reply.status(projection && projection.response?.status ? projection.response.status : 200).send({
            data: serializeGeneratedRestRow(table, row),
            operations: result.operations,
          });
        } });
      }

      if (rest.operations.delete) {
        instance.delete(`${base}/:id`, async (request, reply) => {
          const context = await requireRestContext(request);
          const { id } = request.params as { id: string };
          const { valuesBody, controls } = splitMutationBody(request.body ?? {});
          if (
            valuesBody &&
            typeof valuesBody === "object" &&
            Object.keys(valuesBody as Record<string, unknown>).length > 0
          ) {
            throw new HttpError(
              400,
              "BAD_USER_INPUT",
              "Delete body contains an unknown control field.",
            );
          }
          const result = await executeEntityOperation(context.db, context.session, {
            operation: entityOperationRef(table, "delete"),
            offerIntents,
            input: { id, ...controls },
          });
          if (result.intent !== "delete") throw new Error("Unexpected entity result.");
          if ("error" in result) throw new OperationFailure(result.error);
          // Taken over: not deleted yet, and not missing either.
          if (isOperationAccepted(result)) {
            return reply.status(202).send({ accepted: result.accepted, operations: result.operations });
          }
          const deleted = result.data.deleted;
          if (!deleted) {
            throw new HttpError(404, "NOT_FOUND", "Resource not found.");
          }
          return reply.send({ data: result.data, operations: result.operations });
        });
      }
    }
  });
}
