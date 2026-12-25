import { describe, expect, it } from "vitest";
import {
  ContactResolutionSchema,
  ProfileVerificationBlock,
} from "../api/item_read_schemas";

describe("ContactResolutionSchema", () => {
  it("accepts a resolved and an unresolved contact", () => {
    expect(
      ContactResolutionSchema.parse({ value: "+919800000000", source: "item" })
        .source,
    ).toBe("item");
    expect(
      ContactResolutionSchema.parse({ value: null, source: null }).value,
    ).toBeNull();
  });

  it("refuses an unknown source", () => {
    expect(
      ContactResolutionSchema.safeParse({ value: "x", source: "aggregator" })
        .success,
    ).toBe(false);
  });
});

describe("ProfileVerificationBlock", () => {
  const block = {
    status: "verified",
    required: ["name"],
    optional: [],
    missing_required: [],
    changed_fields: [],
    fields_to_check_again: [],
    verified_fields: ["name"],
    verified_by: "org_1",
    verified_at: "2026-12-24T10:00:00Z",
    to_sign: { attributes: { name: { hash: "abc", required: true } } },
  };

  it("accepts a verified block with attributes to sign", () => {
    expect(
      ProfileVerificationBlock.parse(block).to_sign?.attributes.name.required,
    ).toBe(true);
  });

  it("refuses an unknown status and an attribute without a hash", () => {
    expect(
      ProfileVerificationBlock.safeParse({ ...block, status: "expired" })
        .success,
    ).toBe(false);
    expect(
      ProfileVerificationBlock.safeParse({
        ...block,
        to_sign: { attributes: { name: { required: true } } },
      }).success,
    ).toBe(false);
  });
});
