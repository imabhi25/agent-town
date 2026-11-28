// Bright light-mode architectural palette for the harmonized 2D PixiJS schematic.
export const PALETTE = {
  bg: 0xf7f7f9,
  ground: 0xe2e5ee,
  ink: 0x1e2433,
  planner: 0xede8fe, // soft lavender
  queue: 0xfef3d6, // soft cream/gold
  yard: 0xe4f6ec, // soft mint
  downstream: 0xe4f2fe, // soft sky
  done: 0xdcf5e7, // soft emerald
  dlq: 0xfde7ea, // soft rose
  // worker states
  idle: 0x94a3b8,
  busy: 0x3b82f6,
  retrying: 0xf59e0b,
  failed: 0xef4444,
  success: 0x16a34a,
  gateOpen: 0x16a34a,
  gateClosed: 0xef4444,
} as const;

export type WorkerStateName = "idle" | "busy" | "retrying" | "failed" | "success";
