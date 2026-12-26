const { generateAlumniId } = require("../utils/idGenerator");

describe("Alumni ID Generation Logic", () => {
  it("should generate a correctly formatted random ID for a valid year", async () => {
    const id = await generateAlumniId(2025);
    expect(id).toMatch(/^ASC\/2025\/[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);
  });

  it("should generate unique IDs across consecutive calls", async () => {
    const id1 = await generateAlumniId(2025);
    const id2 = await generateAlumniId(2025);
    expect(id1).not.toBe(id2);
  });

  it("should fall back to the current year when given an invalid year", async () => {
    const currentYear = new Date().getFullYear();
    const id = await generateAlumniId("invalid");
    expect(id).toMatch(
      new RegExp(`^ASC/${currentYear}/[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$`),
    );
  });
});

describe("Mongo Key Sanitizer", () => {
  const { sanitizeMongoKeys } = require("../utils/sanitize");

  it("strips MongoDB operators, dotted keys, and prototype pollution keys", () => {
    const payload = JSON.parse(
      '{"email":"user@ascon.gov.ng","$ne":null,"a.b":1,"__proto__":{"isAdmin":true},"nested":{"$gt":"","ok":"yes"}}',
    );
    sanitizeMongoKeys(payload);

    expect(payload.email).toBe("user@ascon.gov.ng");
    expect(payload.$ne).toBeUndefined();
    expect(payload["a.b"]).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(payload, "__proto__")).toBe(false);
    expect(payload.nested.$gt).toBeUndefined();
    expect(payload.nested.ok).toBe("yes");
  });

  it("throws 400 AppError when nesting exceeds maximum depth", () => {
    let deep = { ok: true };
    for (let i = 0; i < 20; i++) {
      deep = { child: deep };
    }
    expect(() => sanitizeMongoKeys(deep)).toThrow(/nesting depth/i);
  });
});
