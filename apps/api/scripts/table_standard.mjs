/**
 * Table standard rules (docs/standards/table-standard.md), checked against a
 * catalog read from Postgres. Pure: no database access, so it is unit-tested.
 * Violation ids are `<rule>:<table>` or `<rule>:<table>.<column>`; ids listed in
 * the registry's baseline are known breaks, fixed when the table next changes.
 */

const REQUIRED_COLUMNS = {
  entity: ["created_at", "updated_at", "created_by", "updated_by", "version"],
  link: ["created_at"],
  ledger: ["created_at"],
  reference_copy: ["source_version", "synced_at"],
  read_model: [],
  operational: [],
  not_a_table: [],
};

export function checkTableStandard(catalog, registry) {
  const found = [];
  const tables = catalog.tables.filter((t) => !t.isPartitionChild);
  const names = new Set(tables.map((t) => t.name));
  const columnsOf = (table) => catalog.columns.filter((c) => c.table === table);

  for (const t of tables) {
    const entry = registry.tables[t.name];
    if (!entry) found.push(`unregistered:${t.name}`);
    else if (!Object.hasOwn(REQUIRED_COLUMNS, entry.class))
      found.push(`unknown_class:${t.name}`);
    if (!t.comment) found.push(`missing_comment:${t.name}`);
    const cols = columnsOf(t.name);
    const colNames = new Set(cols.map((c) => c.name));
    for (const required of (entry && REQUIRED_COLUMNS[entry.class]) || []) {
      if (!colNames.has(required))
        found.push(`missing_column:${t.name}.${required}`);
    }
    for (const c of cols) {
      const id = `${t.name}.${c.name}`;
      if (c.dataType === "timestamp without time zone")
        found.push(`timestamp_without_tz:${id}`);
      if (c.dataType === "boolean" && c.nullable)
        found.push(`nullable_boolean:${id}`);
      if (c.dataType === "text" && c.name.endsWith("_json"))
        found.push(`json_in_text:${id}`);
      if (!c.comment) found.push(`missing_comment:${id}`);
    }
  }

  for (const fk of catalog.foreignKeys) {
    if (!names.has(fk.table)) continue;
    const covered = catalog.indexes.some(
      (ix) =>
        ix.table === fk.table &&
        fk.columns.every((col, i) => ix.leadingColumns[i] === col),
    );
    if (!covered)
      found.push(`fk_without_index:${fk.table}.${fk.columns.join(",")}`);
  }

  for (const name of Object.keys(registry.tables)) {
    if (!names.has(name)) found.push(`unknown_table:${name}`);
  }

  const baseline = new Set(registry.baseline);
  const unique = [...new Set(found)].sort();
  return {
    violations: unique.filter((v) => !baseline.has(v)),
    stale: [...baseline].filter((b) => !unique.includes(b)).sort(),
    all: unique,
  };
}
