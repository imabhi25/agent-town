// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GoalResults, planSummary } from "./GoalResults";

afterEach(cleanup);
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
