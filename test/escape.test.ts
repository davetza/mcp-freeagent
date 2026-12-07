import { describe, it, expect } from "vitest";
import { escape } from "../worker/src/html.js";

describe("escape (S6: covers single quote)", () => {
  it("escapes all five attribute-context chars", () => {
    expect(escape(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");
  });
  it("escapes single quote (the S6 fix)", () => {
    expect(escape("it's")).toBe("it&#39;s");
  });
  it("leaves safe text untouched", () => {
    expect(escape("DT5 Consulting Ltd")).toBe("DT5 Consulting Ltd");
  });
  it("neutralizes a script-injection attempt", () => {
    expect(escape(`"><script>alert(1)</script>`)).toBe(
      "&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;",
    );
  });
});
