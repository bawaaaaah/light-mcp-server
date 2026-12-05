import { expect } from "chai";
import { attachmentName } from "../../src/cli/download-name.js";

describe("attachmentName (the name light pack saves under)", () => {
  const fallback = "show.lightshow";

  it("reads an unquoted token and a quoted name with its backslash escapes", () => {
    expect(attachmentName("attachment; filename=spectacle.lightshow", fallback)).to.equal("spectacle.lightshow");
    expect(attachmentName('attachment; filename="a b.lightshow"', fallback)).to.equal("a b.lightshow");
    expect(attachmentName('attachment; filename="it\\\'s \\(new\\).lightshow"', fallback)).to.equal("it's (new).lightshow");
  });

  it("prefers filename* (RFC 8187, decoded) over the ASCII fallback, wherever it stands", () => {
    expect(attachmentName(`attachment; filename="?t?.lightshow"; filename*=UTF-8''%C3%89t%C3%A9.lightshow`, fallback)).to.equal("Été.lightshow");
    expect(attachmentName(`attachment; filename*=UTF-8''%C3%89t%C3%A9.lightshow; filename="?t?.lightshow"`, fallback)).to.equal("Été.lightshow");
    expect(attachmentName("attachment; filename=a%20b.mid; filename*=UTF-8''a%2520b.mid", fallback)).to.equal("a%20b.mid");
  });

  it("keeps the plain filename when filename* cannot be decoded", () => {
    expect(attachmentName(`attachment; filename="plain.lightshow"; filename*=bogus`, fallback)).to.equal("plain.lightshow");
  });

  it("keeps only the last part of a path, so nothing is written outside the folder", () => {
    expect(attachmentName("attachment; filename*=UTF-8''..%2F..%2Fescape.lightshow", fallback)).to.equal("escape.lightshow");
    expect(attachmentName('attachment; filename="..\\\\up.lightshow"', fallback)).to.equal("up.lightshow");
  });

  it("falls back without a header, without a name, on an unusable name or an unreadable header", () => {
    expect(attachmentName(null, fallback)).to.equal(fallback);
    expect(attachmentName("", fallback)).to.equal(fallback);
    expect(attachmentName("attachment", fallback)).to.equal(fallback);
    expect(attachmentName('attachment; filename=".."', fallback)).to.equal(fallback);
    expect(attachmentName("attachment; filename*=UTF-8''a%0Ab.lightshow", fallback)).to.equal(fallback);
    expect(attachmentName("attachment; filename=", fallback)).to.equal(fallback);
    expect(attachmentName("not a header ;;; =", fallback)).to.equal(fallback);
  });

  it("falls back on a C1 control character (NEL), not only C0 and DEL", () => {
    expect(attachmentName("attachment; filename*=UTF-8''a%C2%85b.lightshow", fallback)).to.equal(fallback);
    expect(attachmentName("attachment; filename*=UTF-8''a%7Fb.lightshow", fallback)).to.equal(fallback);
  });

  it("falls back on a name Windows refuses or misreads, on every platform", () => {
    expect(attachmentName("attachment; filename*=UTF-8''C%3Aconcert.lightshow", fallback), "drive-relative").to.equal(fallback);
    for (const bad of ["a<b", "a>b", "a:b", 'a\\"b', "a|b", "a?b", "a*b"]) {
      expect(attachmentName(`attachment; filename="${bad}.lightshow"`, fallback), bad).to.equal(fallback);
    }
    for (const device of ["NUL", "con", "Prn", "AUX", "COM1", "com9", "LPT1", "lpt9", "nul.lightshow", "CON.tar.gz"]) {
      expect(attachmentName(`attachment; filename=${device}`, fallback), device).to.equal(fallback);
    }
    expect(attachmentName('attachment; filename="concert."', fallback), "trailing dot").to.equal(fallback);
    expect(attachmentName('attachment; filename="concert "', fallback), "trailing space").to.equal(fallback);
    // close to a reserved name, but not one
    for (const fine of ["console.lightshow", "COM10.lightshow", "nully.lightshow", "auxiliary.lightshow"]) {
      expect(attachmentName(`attachment; filename=${fine}`, fallback), fine).to.equal(fine);
    }
  });
});
