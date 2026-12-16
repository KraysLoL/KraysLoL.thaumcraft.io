import { solve } from "./solver.js";

self.onmessage = ({ data }) => {
  try {
    const result = solve(data, (done, total) => self.postMessage({ progress: [done, total] }));
    self.postMessage(result);
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
