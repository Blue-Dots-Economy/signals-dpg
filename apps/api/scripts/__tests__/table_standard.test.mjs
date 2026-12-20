import { describe, expect, it } from "vitest";
import { checkTableStandard } from "../table_standard.mjs";

const col = (table, name, dataType = "text", extra = {}) => ({
  table,
  name,
  dataType,
  nullable: false,
  comment: "c",
  ...extra,
});
const tbl = (name, extra = {}) => ({
  name,
  isPartitionChild: false,
  comment: "c",
  ...extra,
});
const entityCols = (t) =>
  ["created_at", "updated_at"]
    .map((n) => col(t, n, "timestamp with time zone"))
    .concat(
      ["created_by", "updated_by"].map((n) => col(t, n)),
      [col(t, "version", "integer"), col(t, "id", "uuid")],
    );
const catalog = (over = {}) => ({
  tables: [],
  columns: [],
  foreignKeys: [],
  indexes: [],
  ...over,
});
const reg = (tables, baseline = []) => ({ tables, baseline });

describe("checkTableStandard", () => {
  it("flags an unregistered table", () => {
    const r = checkTableStandard(
      catalog({ tables: [tbl("widgets")] }),
      reg({}),
    );
    expect(r.violations).toContain("unregistered:widgets");
  });

  it("flags timestamp without time zone", () => {
    const c = catalog({
      tables: [tbl("items")],
      columns: [col("items", "archived_at", "timestamp without time zone")],
    });
    const r = checkTableStandard(c, reg({ items: { class: "read_model" } }));
    expect(r.violations).toContain("timestamp_without_tz:items.archived_at");
  });

  it("requires entity metadata", () => {
    const c = catalog({
      tables: [tbl("account"), tbl("consent_record"), tbl("organization")],
      columns: entityCols("account").filter((x) => x.name !== "version"),
    });
    const r = checkTableStandard(
      c,
      reg({
        account: { class: "entity" },
        consent_record: { class: "ledger" },
        organization: { class: "reference_copy" },
      }),
    );
    expect(r.violations).toContain("missing_column:account.version");
    expect(r.violations).toContain("missing_column:consent_record.created_at");
    expect(r.violations).toContain("missing_column:organization.synced_at");
  });

  it("flags nullable boolean", () => {
    const c = catalog({
      tables: [tbl("items")],
      columns: [col("items", "is_draft", "boolean", { nullable: true })],
    });
    expect(
      checkTableStandard(c, reg({ items: { class: "read_model" } })).violations,
    ).toContain("nullable_boolean:items.is_draft");
  });

  it("flags a foreign key with no index starting with its columns", () => {
    const base = {
      tables: [tbl("profile_contact")],
      columns: [
        col("profile_contact", "created_at", "timestamp with time zone"),
      ],
      foreignKeys: [{ table: "profile_contact", columns: ["contact_id"] }],
    };
    const registry = reg({ profile_contact: { class: "link" } });
    expect(checkTableStandard(catalog(base), registry).violations).toContain(
      "fk_without_index:profile_contact.contact_id",
    );
    const indexed = catalog({
      ...base,
      indexes: [
        { table: "profile_contact", leadingColumns: ["contact_id", "item_id"] },
      ],
    });
    expect(checkTableStandard(indexed, registry).violations).not.toContain(
      "fk_without_index:profile_contact.contact_id",
    );
  });

  it("flags text columns named *_json", () => {
    const c = catalog({
      tables: [tbl("items")],
      columns: [col("items", "meta_json", "text")],
    });
    expect(
      checkTableStandard(c, reg({ items: { class: "read_model" } })).violations,
    ).toContain("json_in_text:items.meta_json");
  });

  it("flags missing comments", () => {
    const c = catalog({
      tables: [tbl("account", { comment: null })],
      columns: entityCols("account").concat([
        col("account", "role", "text", { comment: null }),
      ]),
    });
    const r = checkTableStandard(c, reg({ account: { class: "entity" } }));
    expect(r.violations).toContain("missing_comment:account");
    expect(r.violations).toContain("missing_comment:account.role");
  });

  it("skips partition children", () => {
    const c = catalog({
      tables: [
        tbl("items_blue_dot", { isPartitionChild: true, comment: null }),
      ],
      columns: [col("items_blue_dot", "x", "timestamp without time zone")],
    });
    expect(checkTableStandard(c, reg({})).violations).toEqual([]);
  });

  it("baseline hides known violations and reports stale entries", () => {
    const c = catalog({ tables: [tbl("widgets")] });
    const r = checkTableStandard(
      c,
      reg({}, ["unregistered:widgets", "unregistered:gone"]),
    );
    expect(r.violations).not.toContain("unregistered:widgets");
    expect(r.stale).toEqual(["unregistered:gone"]);
  });

  it("flags an unknown or missing class instead of skipping its rules", () => {
    const c = catalog({ tables: [tbl("account"), tbl("contact")] });
    const r = checkTableStandard(
      c,
      reg({ account: { class: "entiy" }, contact: {} }),
    );
    expect(r.violations).toContain("unknown_class:account");
    expect(r.violations).toContain("unknown_class:contact");
  });

  it("flags a registry entry with no table in the database", () => {
    const r = checkTableStandard(
      catalog(),
      reg({ ghost: { class: "entity" } }),
    );
    expect(r.violations).toContain("unknown_table:ghost");
  });
});
