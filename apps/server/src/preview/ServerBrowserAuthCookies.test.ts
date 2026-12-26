import { describe, expect, it } from "vite-plus/test";

import { selectAuthOriginCookies } from "./ServerBrowser.ts";

describe("selectAuthOriginCookies", () => {
  const nowMs = 1_800_000_000_000;
  const futureSec = Math.floor(nowMs / 1000) + 3600;
  const pastSec = Math.floor(nowMs / 1000) - 60;

  it("rejects parent host-only cookies while allowing exact host and leading-dot domain cookies", () => {
    const result = selectAuthOriginCookies(
      [
        {
          name: "SessionId",
          value: "parent-host-only",
          domain: "example.com",
          path: "/",
          expires: futureSec,
          secure: true,
        },
        {
          name: "Other",
          value: "subdomain-domain-cookie",
          domain: ".example.com",
          path: "/",
          expires: futureSec,
          secure: true,
        },
        {
          name: "ExactOnly",
          value: "exact-value",
          domain: "bo-qa.example.com",
          path: "/",
          expires: futureSec,
          secure: true,
        },
      ],
      "https://bo-qa.example.com",
      new Set(["SessionId", "Other", "ExactOnly"]),
      nowMs,
    );

    expect(result).toEqual({
      Other: "subdomain-domain-cookie",
      ExactOnly: "exact-value",
    });
  });

  it("prefers exact host match over parent domain cookie regardless of array order", () => {
    const result = selectAuthOriginCookies(
      [
        {
          name: "SessionId",
          value: "exact-bo-qa",
          domain: "bo-qa.example.com",
          path: "/",
          expires: -1,
          secure: true,
        },
        {
          name: "SessionId",
          value: "parent-wildcard",
          domain: ".example.com",
          path: "/",
          expires: -1,
          secure: true,
        },
      ],
      "https://bo-qa.example.com",
      new Set(["SessionId"]),
      nowMs,
    );

    expect(result).toEqual({ SessionId: "exact-bo-qa" });
  });

  it("filters expired, secure-on-http, empty, and unrequested cookies", () => {
    const result = selectAuthOriginCookies(
      [
        {
          name: "Expired",
          value: "old",
          domain: "localhost",
          path: "/",
          expires: pastSec,
          secure: false,
        },
        {
          name: "SecureOnHttp",
          value: "secret",
          domain: "localhost",
          path: "/",
          expires: -1,
          secure: true,
        },
        {
          name: "NotRequested",
          value: "ignore",
          domain: "localhost",
          path: "/",
          expires: -1,
          secure: false,
        },
        {
          name: "Valid",
          value: "ok",
          domain: "localhost",
          path: "/",
          expires: -1,
          secure: false,
        },
      ],
      "http://localhost:8080",
      new Set(["Expired", "SecureOnHttp", "Valid"]),
      nowMs,
    );

    expect(result).toEqual({ Valid: "ok" });
  });
});
