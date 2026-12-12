import { createRecognizer } from "./vision.js";

let recognize;
self.onmessage = ({ data }) => {
  try {
    if (data.models) recognize = createRecognizer(data.models);
    else self.postMessage(recognize(data));
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
