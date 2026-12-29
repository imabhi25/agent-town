// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GoalResults, planSummary } from "./GoalResults";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const done = {
  id: "a", status: "succeeded",
  result: { tasks: [{ key: "t1", name: "Draft", output: { text: "Keep <b>this</b> literal" } }] },
};

it("loads the selected goal's outputs on demand and renders them as plain text", async () => {
  const load = vi.fn().mockResolvedValue(done);
  render(<GoalResults id="a" load={load} />);
  const toggle = screen.getByText("Task results");
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  expect(await screen.findByText("Keep <b>this</b> literal")).toBeTruthy();
  expect(screen.queryByText("Gemini")).toBeNull();
  expect(screen.queryByText("Demo")).toBeNull();
  expect(load).toHaveBeenCalledWith("a");
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(load).toHaveBeenCalledTimes(1);
});

it("labels each output independently when the budget runs out mid-goal", async () => {
  const load = vi.fn().mockResolvedValue({
    ...done,
    result: { tasks: [
      { key: "a", name: "Plan", output: { text: "First", source: "gemini" } },
      { key: "b", name: "Draft", output: { text: "Second", source: "mock", fallback_reason: "daily_cap" } },
      { key: "c", name: "Review", output: { text: "Third", source: "unknown provider" } },
      { key: "d", name: "Finish", output: { text: "Final", source: "gemini", used_backup: true } },
    ] },
  });
  render(<GoalResults id="a" load={load} />);
  fireEvent.click(screen.getByText("Task results"));
  expect(await screen.findByText("Gemini")).toBeTruthy();
  expect(screen.getByText("Demo · daily limit")).toBeTruthy();
  expect(screen.getByText("Gemini · backup")).toBeTruthy();
  expect(screen.queryByText("unknown provider")).toBeNull();
  expect(screen.getByText("Third")).toBeTruthy();
});

it("keeps old and unknown reasons generic and preset plans quiet", () => {
  expect(planSummary("mock", undefined)).toBe("This goal uses a demo plan.");
  expect(planSummary("mock", "private data")).toBe("This goal uses a demo plan.");
  expect(planSummary("fallback", "invalid_plan")).toContain("invalid plan");
  expect(planSummary("fixed", undefined)).toBe("");
  expect(planSummary("gemini", undefined)).toBe("Gemini planned this goal.");
  expect(planSummary("gemini", null, true)).toContain("backup model");
  expect(planSummary("mock", "daily_cap")).toContain("00:00 UTC");
  expect(planSummary("mock", "rate_limited")).toContain("rate limit");
  expect(planSummary("mock", "timeout")).toContain("timed out");
  expect(planSummary("mock", "unavailable")).toContain("unavailable");
  expect(planSummary("mock", "disabled")).toContain("switched off");
});

it("rejects a response for another goal and offers a retry", async () => {
  const load = vi.fn().mockResolvedValueOnce({ ...done, id: "b" }).mockResolvedValueOnce(done);
  render(<GoalResults id="a" load={load} />);
  fireEvent.click(screen.getByText("Task results"));
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByText("Draft")).toBeNull();
  fireEvent.click(retry);
  expect(await screen.findByText("Draft")).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
});

const reviewed = {
  ...done,
  tasks: [
    { id: "r", key: "t10", depends_on: ["p", "s"] },
    { id: "p", key: "t1", depends_on: [] },
    { id: "s", key: "t2", depends_on: [] },
  ],
  result: { tasks: [
    { key: "t1", name: "Research", output: { text: "Notes", source: "mock" } },
    { key: "t10", name: "Review", output: { text: "A <safe> result", source: "gemini", used_backup: true } },
    { key: "t2", name: "Draft", output: { text: "Partial", source: "gemini" } },
  ] },
};

it("shows the final answer first by dependency, even with t10 before t2", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const load = vi.fn().mockResolvedValue(reviewed);
  render(<GoalResults id="a" load={load} />);
  fireEvent.click(screen.getByText("Task results"));
  expect(await screen.findByText("Final result")).toBeTruthy();
  expect(screen.getByText("A <safe> result")).toBeTruthy();
  expect(screen.getByText("Gemini · backup")).toBeTruthy();
  const step = screen.getByText("Research").closest("details")!;
  expect(step.open).toBe(false);
  fireEvent.click(screen.getByText("Research"));
  expect(step.open).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Copy result" }));
  expect(await screen.findByText("Copied")).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith("A <safe> result");
  expect(load).toHaveBeenCalledTimes(1);
});

it("preserves access to the result if clipboard permission is denied", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error()) } });
  render(<GoalResults id="a" load={async () => reviewed} />);
  fireEvent.click(screen.getByText("Task results"));
  fireEvent.click(await screen.findByRole("button", { name: "Copy result" }));
  expect(await screen.findByText(/select the text/i)).toBeTruthy();
  expect(screen.getByText("A <safe> result")).toBeTruthy();
});

it("styles plain answer headings and labels without rendering model-provided HTML", async () => {
  const text = "### Picnic\n1. **Pack:** Bring a blanket.\n<img src=x onerror=alert(1)>";
  const load = async () => ({
    ...done, result: { tasks: [{ key: "a", name: "Draft", output: { text } }] },
  });
  const { container } = render(<GoalResults id="a" load={load} />);
  fireEvent.click(screen.getByText("Task results"));
  expect(await screen.findByRole("heading", { name: "Picnic" })).toBeTruthy();
  expect(screen.getByText("Pack:").tagName).toBe("B");
  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
});

it("keeps formatted code exactly as supplied", async () => {
  const text = "```py\n### Power\nprint(2 ** 2)\n```";
  const load = async () => ({
    ...done, result: { tasks: [{ key: "a", name: "Test", output: { text } }] },
  });
  const { container } = render(<GoalResults id="a" load={load} />);
  fireEvent.click(screen.getByText("Task results"));
  await screen.findByText("Test");
  expect(container.querySelector(".task-results p")?.textContent).toBe(text);
});

it("does not invent a final answer for an older plan with multiple end tasks", async () => {
  const load = async () => ({ ...reviewed, tasks: reviewed.tasks.map(t => ({ ...t, depends_on: [] })) });
  render(<GoalResults id="a" load={load} />);
  fireEvent.click(screen.getByText("Task results"));
  expect(await screen.findByText("Partial")).toBeTruthy();
  expect(screen.queryByText("Final result")).toBeNull();
});
