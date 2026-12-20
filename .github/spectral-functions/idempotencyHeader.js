// A POST that answers 201 or 202 creates or starts something, so it must accept
// an Idempotency-Key header (docs/standards/api-standard.md, safe retries).
export default function idempotencyHeader(operation, _opts, context) {
  const codes = Object.keys(operation?.responses ?? {});
  if (!codes.some((c) => c === "201" || c === "202")) return [];
  const params = operation.parameters ?? [];
  const has = params.some(
    (p) =>
      p?.in === "header" && String(p?.name).toLowerCase() === "idempotency-key",
  );
  return has
    ? []
    : [
        {
          message:
            "POST answering 201/202 must accept an Idempotency-Key header.",
          path: [...context.path, "parameters"],
        },
      ];
}
