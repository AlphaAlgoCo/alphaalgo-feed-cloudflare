import type { FeedEventV3 } from "../src/types.ts";

export interface MockReplayStep {
  label: string;
  event: FeedEventV3;
  expectedStatus: number;
  tamperBody?: boolean;
}

export declare const SINGLE_EVENT_KINDS: string[];
export declare const SCENARIO_NAMES: string[];
export declare function buildMockEvent(
  kind: string,
  now: number,
  tag?: string,
): FeedEventV3;
export declare function buildScenario(
  name: string,
  now: number,
  tag?: string,
): MockReplayStep[];
