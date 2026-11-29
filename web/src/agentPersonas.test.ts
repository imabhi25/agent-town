import { describe, expect, it } from "vitest";
import { AGENT_PERSONAS, agentLabel, districtTitle, workerPersona } from "./agentPersonas";

describe("agentPersonas", () => {
  it("maps internal worker IDs deterministically to distinct number-free personas", () => {
    const firstEight = Array.from({ length: 8 }, (_, i) => workerPersona(`worker-${i + 1}`));
    expect(firstEight).toEqual([...AGENT_PERSONAS]);
    for (const name of firstEight) {
      expect(name).not.toMatch(/\d/);
    }
    expect(workerPersona("worker-9")).toBe("Researcher");
    expect(workerPersona("live-alpha")).not.toMatch(/\d/);
  });

  it("prefers the task role when provided cleanly", () => {
    expect(agentLabel("worker-1", "Designer")).toBe("Designer");
    expect(agentLabel("worker-1", "   ")).toBe("Researcher");
    expect(agentLabel("worker-2", null)).toBe("Architect");
  });

  it("maps zone numbers to thematic district titles without numbers", () => {
    const titles = [1, 2, 3, 4, 5, 6].map((z) => districtTitle(z));
    expect(titles).toEqual([
      "Discovery",
      "Architecture",
      "Construction",
      "Verification",
      "Launch",
      "Operations",
    ]);
    for (const title of titles) {
      expect(title).not.toMatch(/\d/);
    }
  });
});
