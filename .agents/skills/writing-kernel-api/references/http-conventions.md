# writing-kernel-api: DTO Validation, People in Responses, and Error Codes

Part of [SKILL.md](../SKILL.md).

## Parameter validation: zod DTOs

```ts
const CreateSchema = z.object({ name: z.string().min(1).max(100) });
class WidgetCreateBody extends createZodDto(CreateSchema, "WidgetCreateBody") {}

@Post()
async create(@ZBody(WidgetCreateBody) body: z.infer<typeof CreateSchema>) {}
```

`createZodDto` (`src/infra/validation/create-zod-dto.ts`) turns a zod schema into a named DTO class; `@ZBody(Dto)` / `@ZQuery(Dto)` / `@ZParam(Dto)` pass the DTO to the global validation pipe (no decorator metadata, so a bare `@Body()` typed with a DTO is never validated and `kc-zod-pipe` rejects it) and feed the OpenAPI document (`http.swagger`, served at `/docs`). A failure returns 400 `validation_failed` with `details` as the list of field problems. Route parameters that need validation go through a `@ZParam` DTO too (decision R20), so `details[].path` names the parameter. Give every string an upper bound (`max`) to prevent oversized input.

Declare every controller method's return type (`Promise<{ items: ItemView[] }>`, a union for
answers that differ): `pnpm check:web-api-parity` compares it, and the `z.input` of the
`@ZBody` schema, with the web's hand-written types, so a renamed, dropped or narrowed field fails
there naming the route; fix the web type it names in the same change. A view field read from a
column typed `string` that only holds an enum is typed as that enum (`kind: ReportBodyInput["kind"]`),
or the web cannot switch on it safely.

## People in responses

A response that shows a person carries their avatar through `identity/account-avatar.ts`: join
`accounts` and select `avatarColumns(eb, alias, prefix)` (one prefix per person in the row), read it
with `personAvatarUrl`, or turn ids into `PersonRef { id, name, avatarUrl }` with one `loadPeople`
call; responses returning log events add a `people` map, never a change to logged payloads. A gone
account is `null` (or absent from `people`), never an empty name. Avatars are display data: Platform
operation outputs never carry `avatarUrl` (the model never sees a face).

## Error codes

- Business errors throw `new ApiError(code, message)` (`src/errors.ts`); register a new code in `ERROR_CODES` first (code -> HTTP status), named `<domain>.<snake>`.
- `message` is **always English**; the UI uses `code` as the i18n key. Do not put secrets, password hashes or internal exception text into `message` / `details`.
- The response envelope is uniformly `{ error: { code, message, details? } }`, produced by `http/error.filter.ts`; framework errors (Nest `HttpException`, Fastify's body too large / unsupported media type and so on) are mapped to generic codes by the status table in that file: 400 `validation_failed`, 401 `auth.required`, 403 `forbidden`, 404 `not_found`, 409 `conflict`, 413 `payload_too_large`, 415 `unsupported_media_type`, 429 `rate_limited`, anything outside the table `internal`; unknown exceptions are always 500 `internal`, not echoed.
- 5xx is logged, with the path redacted by `redactPath` (an invitation token segment becomes `:token`, any segment starting with `cap_` becomes `:redacted`); do not put the raw URL or a token into log fields separately.
