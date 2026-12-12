import { searchReadingV2 } from "./search_engine.js";

self.onmessage = ({ data: { id, args } }) => {
  try {
    self.postMessage({ id, options: searchReadingV2(...args) });
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  }
};
