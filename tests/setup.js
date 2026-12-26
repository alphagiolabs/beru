import { afterAll } from "vitest";
import { createTestEnvironment } from "../scripts/test-environment.mjs";

const testEnvironment = createTestEnvironment();
const previousEnvironment = Object.fromEntries(
  Object.keys(testEnvironment.env).map((key) => [key, process.env[key]]),
);
Object.assign(process.env, testEnvironment.env);

afterAll(async () => {
  try {
    await testEnvironment.cleanup();
  } finally {
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

class ResizeObserverStub {
  constructor(callback) {
    this.callback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

globalThis.ResizeObserver = ResizeObserverStub;
if (typeof window !== "undefined") {
  window.ResizeObserver = ResizeObserverStub;
}

if (typeof Element !== "undefined") {
  if (typeof Element.prototype.scrollTo !== "function") {
    Element.prototype.scrollTo = function scrollTo() {};
  }
  if (typeof Element.prototype.getBoundingClientRect !== "function") {
    Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
      return {
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        top: 0,
        left: 0,
        bottom: 0,
        right: 0,
        toJSON() {
          return {};
        },
      };
    };
  }
}
