import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { test } from "node:test";

test("cache service handles Redis failures, invalidation, and concurrent misses", async (t) => {
  const originalUrl = process.env.UPSTASH_REDIS_REST_URL;
  const originalToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const originalError = console.error;
  console.error = () => {};

  try {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    const disabledCache = await import("../src/lib/cache.js?disabled-cache-test");
    let disabledLoads = 0;
    await disabledCache.getOrSetCache("disabled", {}, async () => ++disabledLoads);
    process.env.UPSTASH_REDIS_REST_URL = "http://127.0.0.1:1";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
    await disabledCache.getOrSetCache("disabled", {}, async () => ++disabledLoads);
    assert.equal(disabledLoads, 2, "disabled Redis initialization is not retried");

    const values = new Map();
    const failNext = new Map();
    const writes = [];
    const increments = [];
    let now = Date.now();

    const execute = (command) => {
      const [rawOperation, key, value, expiryMode, expirySeconds] = command;
      const operation = rawOperation.toLowerCase();
      const failuresLeft = failNext.get(operation) || 0;
      if (failuresLeft > 0) {
        failNext.set(operation, failuresLeft - 1);
        throw new Error(`Simulated ${operation} failure`);
      }

      if (operation === "get") {
        const entry = values.get(key);
        if (!entry || (entry.expiresAt !== null && entry.expiresAt <= now)) {
          values.delete(key);
          return null;
        }
        return entry.value;
      }
      if (operation === "mget") {
        return command.slice(1).map((versionKey) => {
          const entry = values.get(versionKey);
          return entry ? entry.value : null;
        });
      }
      if (operation === "set") {
        const ttl = String(expiryMode).toLowerCase() === "ex"
          ? Number(expirySeconds)
          : null;
        writes.push({ key, ttl });
        values.set(key, {
          value,
          expiresAt: ttl === null ? null : now + ttl * 1000,
        });
        return "OK";
      }
      if (operation === "incr") {
        increments.push(key);
        const next = Number(values.get(key)?.value || 0) + 1;
        values.set(key, { value: String(next), expiresAt: null });
        return next;
      }

      throw new Error(`Unsupported test Redis command: ${operation}`);
    };

    const server = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const isPipeline = new URL(request.url, "http://localhost").pathname.includes(
        "pipeline"
      );
      if (isPipeline) {
        const results = body.map((command) => {
          try {
            return { result: execute(command), error: null };
          } catch (error) {
            return { result: null, error: error.message };
          }
        });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(results));
        return;
      }

      try {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ result: execute(body) }));
      } catch (error) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: error.message }));
      }
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));

    process.env.UPSTASH_REDIS_REST_URL =
      `http://127.0.0.1:${server.address().port}`;
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
    const cache = await import("../src/lib/cache.js?redis-cache-test");

    await t.test("caches JSON values including falsy values and null", async () => {
      const cases = [
        ["object", { answer: 42 }],
        ["array", ["a", 2]],
        ["string", "value"],
        ["number", 0],
        ["boolean", false],
        ["empty-string", ""],
        ["null", null],
      ];

      for (const [key, expected] of cases) {
        let loads = 0;
        const load = async () => {
          loads += 1;
          return expected;
        };
        assert.deepEqual(await cache.getOrSetCache("types", key, load), expected);
        assert.deepEqual(await cache.getOrSetCache("types", key, load), expected);
        assert.equal(loads, 1, `${key} should be cached`);
      }
      assert.equal(writes.find((entry) => entry.ttl === 60)?.ttl, 60);
      assert.equal(writes.find((entry) => entry.ttl === 86400)?.ttl, 86400);
    });

    await t.test("Redis client is initialized once per module instance", async () => {
      const configuredUrl = process.env.UPSTASH_REDIS_REST_URL;
      process.env.UPSTASH_REDIS_REST_URL = "http://127.0.0.1:1";
      try {
        assert.deepEqual(
          await cache.getOrSetCache("types", "object", async () => {
            throw new Error("initialized Redis client should be reused");
          }),
          { answer: 42 }
        );
      } finally {
        process.env.UPSTASH_REDIS_REST_URL = configuredUrl;
      }
    });

    await t.test("stable key hashing ignores object property order", async () => {
      let loads = 0;
      const load = async () => ++loads;
      assert.equal(
        await cache.getOrSetCache("stable", { a: 1, b: 2 }, load),
        1
      );
      assert.equal(
        await cache.getOrSetCache("stable", { b: 2, a: 1 }, load),
        1
      );
      assert.equal(loads, 1);
    });

    await t.test("corrupted cache entries are treated as misses", async () => {
      const keyHash = createHash("sha256").update("{}").digest("hex");
      values.set(
        `propersol3:cache:corrupt:0:${keyHash}`,
        { value: "{not-json", expiresAt: null }
      );
      assert.equal(
        await cache.getOrSetCache("corrupt", {}, async () => "fresh"),
        "fresh"
      );
      assert.equal(
        await cache.getOrSetCache("corrupt", {}, async () => "should-not-load"),
        "fresh"
      );
    });

    await t.test("loader failures propagate and in-flight work is cleaned up", async () => {
      await assert.rejects(
        cache.getOrSetCache("loader-error", {}, async () => {
          throw new Error("database failure");
        }),
        /database failure/
      );
      assert.equal(
        await cache.getOrSetCache("loader-error", {}, async () => "recovered"),
        "recovered"
      );
    });

    await t.test("Redis read and write failures fall back safely", async () => {
      failNext.set("get", 1);
      assert.equal(
        await cache.getOrSetCache("read-error", {}, async () => "database"),
        "database"
      );

      failNext.set("set", 1);
      assert.equal(
        await cache.getOrSetCache("write-error", {}, async () => "database"),
        "database"
      );
      let loads = 0;
      await cache.getOrSetCache("write-error", {}, async () => ++loads);
      assert.equal(loads, 1, "failed writes must not be reported as cache hits");

      failNext.set("mget", 1);
      let versionReadLoads = 0;
      await cache.getOrSetCache("version-error", {}, async () => ++versionReadLoads);
      await cache.getOrSetCache("version-error", {}, async () => ++versionReadLoads);
      assert.equal(versionReadLoads, 2, "version read failures bypass cache writes");
    });

    await t.test("same-key misses deduplicate, distinct keys load independently", async () => {
      let sameKeyLoads = 0;
      let release;
      const blockedLoad = () =>
        new Promise((resolve) => {
          sameKeyLoads += 1;
          release = () => resolve("shared");
        });
      const first = cache.getOrSetCache("concurrent", { id: 1 }, blockedLoad);
      const second = cache.getOrSetCache("concurrent", { id: 1 }, blockedLoad);
      await new Promise((resolve) => setTimeout(resolve, 10));
      release();
      assert.deepEqual(await Promise.all([first, second]), ["shared", "shared"]);
      assert.equal(sameKeyLoads, 1);

      let differentKeyLoads = 0;
      await Promise.all([
        cache.getOrSetCache("concurrent", { id: 2 }, async () => ++differentKeyLoads),
        cache.getOrSetCache("concurrent", { id: 3 }, async () => ++differentKeyLoads),
      ]);
      assert.equal(differentKeyLoads, 2);
    });

    await t.test("namespace dependencies invalidate only related cache entries", async () => {
      let songLoads = 0;
      let favoriteLoads = 0;
      let unrelatedLoads = 0;
      const loadSongs = async () => ++songLoads;
      const loadFavorites = async () => ++favoriteLoads;
      const loadUnrelated = async () => ++unrelatedLoads;
      await cache.getOrSetCache("songs", {}, loadSongs);
      await cache.getOrSetCache("favorite-songs", { user: "one" }, loadFavorites);
      await cache.getOrSetCache("unrelated", {}, loadUnrelated);
      await cache.invalidateCache("favorite-songs", "favorite-songs");
      assert.equal(increments.filter((key) => key.endsWith(":favorite-songs")).length, 1);
      await cache.getOrSetCache("songs", {}, loadSongs);
      assert.equal(songLoads, 1, "favorite invalidation does not evict songs");
      await cache.getOrSetCache("unrelated", {}, loadUnrelated);
      assert.equal(unrelatedLoads, 1);
      await cache.getOrSetCache("favorite-songs", { user: "one" }, loadFavorites);
      assert.equal(favoriteLoads, 2);

      await cache.invalidateCache("music-catalog");
      await cache.getOrSetCache("songs", {}, loadSongs);
      await cache.getOrSetCache("favorite-songs", { user: "one" }, loadFavorites);
      await cache.getOrSetCache("unrelated", {}, loadUnrelated);
      assert.equal(songLoads, 2);
      assert.equal(favoriteLoads, 3);
      assert.equal(unrelatedLoads, 1, "unrelated namespaces are independent");
    });

    await t.test("favorite negative results are not cached", async () => {
      assert.equal(
        await cache.getOrSetCache(
          "favorite-songs",
          { user: "missing-user" },
          async () => null
        ),
        null
      );
      assert.deepEqual(
        await cache.getOrSetCache(
          "favorite-songs",
          { user: "missing-user" },
          async () => []
        ),
        []
      );
    });

    await t.test("invalidation errors propagate and multiple namespaces are supported", async () => {
      const before = increments.length;
      await cache.invalidateCache("one", "two", "one");
      assert.equal(increments.length - before, 2);

      failNext.set("incr", 1);
      await assert.rejects(cache.invalidateCache("failed"), /Failed|Upstash|Command/i);
    });

    await t.test("TTL can be configured and expired values are misses", async () => {
      let loads = 0;
      const options = { ttlSeconds: 2 };
      assert.equal(
        await cache.getOrSetCache("expires", {}, async () => ++loads, options),
        1
      );
      assert.equal(writes.at(-1).ttl, 2);
      now += 2001;
      assert.equal(
        await cache.getOrSetCache("expires", {}, async () => ++loads, options),
        2
      );
    });

    await t.test("unsupported keys bypass cache and undefined results are not cached", async () => {
      let loads = 0;
      const circular = {};
      circular.self = circular;
      assert.equal(
        await cache.getOrSetCache("invalid-key", circular, async () => ++loads),
        1
      );
      assert.equal(
        await cache.getOrSetCache("undefined-value", {}, async () => {
          loads += 1;
          return undefined;
        }),
        undefined
      );
      assert.equal(
        await cache.getOrSetCache("undefined-value", {}, async () => ++loads),
        3
      );
    });
  } finally {
    console.error = originalError;
    if (originalUrl === undefined) {
      delete process.env.UPSTASH_REDIS_REST_URL;
    } else {
      process.env.UPSTASH_REDIS_REST_URL = originalUrl;
    }
    if (originalToken === undefined) {
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
    } else {
      process.env.UPSTASH_REDIS_REST_TOKEN = originalToken;
    }
  }
});
