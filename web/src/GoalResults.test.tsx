// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GoalResults } from "./GoalResults";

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
  expect(load).toHaveBeenCalledWith("a");
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(load).toHaveBeenCalledTimes(1);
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
