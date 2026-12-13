/**
 * Plugin entry point: registers the `SchlageCloud` dynamic platform (HAP
 * only; no Matter accessories).
 */
import type { API } from "homebridge";
import { PLATFORM_ALIAS } from "./ids.js";
import { SchlagePlatform } from "./platform.js";

export default (api: API): void => {
  api.registerPlatform(PLATFORM_ALIAS, SchlagePlatform);
};
