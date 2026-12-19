import { createHash } from "crypto";
import { Redis } from "@upstash/redis";

const DEFAULT_TTL_SECONDS = 60 * 60 * 24;
const DEFAULT_NULL_TTL_SECONDS = 60;
const CACHE_KEY_PREFIX = "propersol3";
const CACHE_ENTRY_FORMAT = 1;
const MAX_LOGGED_ERRORS = 100;
const MUSIC_CATALOG_DEPENDENCY = Object.freeze(["music-catalog"]);
const MUSIC_CACHE_CONFIG = Object.freeze({
  dependencies: MUSIC_CATALOG_DEPENDENCY,
});

export const CACHE_NAMESPACE_CONFIG = Object.freeze({
  "admin-albums": MUSIC_CACHE_CONFIG,
  albums: MUSIC_CACHE_CONFIG,
  "hottest-albums": MUSIC_CACHE_CONFIG,
  songs: MUSIC_CACHE_CONFIG,
  "featured-songs": MUSIC_CACHE_CONFIG,
  "made-for-you-songs": MUSIC_CACHE_CONFIG,
  "trending-songs": MUSIC_CACHE_CONFIG,
  "favorite-songs": Object.freeze({
    dependencies: MUSIC_CATALOG_DEPENDENCY,
    nullTtlSeconds: 0,
  }),
});

const inFlightLoads = new Map();
const loggedErrors = new Set();
let redis;
let redisInitialized = false;

const logCacheErrorOnce = (key, message) => {
  if (loggedErrors.has(key) || loggedErrors.size >= MAX_LOGGED_ERRORS) {
    return;
  }

  loggedErrors.add(key);
  console.error(`[cache] ${message}`);
};

const logCacheWarningOnce = (key, message) => {
  if (loggedErrors.has(key) || loggedErrors.size >= MAX_LOGGED_ERRORS) {
    return;
  }

  loggedErrors.add(key);
  console.warn(`[cache] ${message}`);
};

const logCacheDebug = (event, namespace) => {
  if (process.env.CACHE_DEBUG === "true") {
    console.debug(`[cache] ${event} namespace="${namespace}"`);
  }
};

const getRedis = () => {
  if (!redisInitialized) {
    const url = process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.UPSTASH_REDIS_REST_TOKEN;

    if (url && token) {
      try {
        redis = new Redis({ url, token });
      } catch {
        logCacheWarningOnce(
          "configuration",
          "Redis cache is disabled because its configuration is invalid."
        );
      }
    } else {
      logCacheWarningOnce(
        "configuration",
        "Redis cache is disabled because its required configuration is missing."
      );
    }

    redisInitialized = true;
  }

  return redis;
};

const versionKey = (namespace) =>
  `${CACHE_KEY_PREFIX}:cache-version:${namespace}`;

const isValidNamespace = (namespace) =>
  typeof namespace === "string" && /^[a-z0-9][a-z0-9:_-]*$/.test(namespace);

const stableSerialize = (value, ancestors = new Set()) => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return JSON.stringify(value);
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new TypeError("Cache keys cannot contain circular references.");
    }

    ancestors.add(value);
    const items = Array.from({ length: value.length }, (_, index) =>
      Object.prototype.hasOwnProperty.call(value, index)
        ? stableSerialize(value[index], ancestors)
        : "null"
    );
    const serialized = `[${items.join(",")}]`;
    ancestors.delete(value);
    return serialized;
  }

  if (
    typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  ) {
    if (ancestors.has(value)) {
      throw new TypeError("Cache keys cannot contain circular references.");
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError("Cache keys cannot contain symbol properties.");
    }

    ancestors.add(value);
    const serialized = `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableSerialize(value[key], ancestors)}`
      )
      .join(",")}}`;
    ancestors.delete(value);
    return serialized;
  }

  throw new TypeError("Cache keys must contain only JSON-compatible values.");
};

const hashCacheKey = (serializedKey) =>
  createHash("sha256").update(serializedKey).digest("hex");

const dataKey = (namespace, versions, serializedKey) => {
  const hash = hashCacheKey(serializedKey);
  return `${CACHE_KEY_PREFIX}:cache:${namespace}:${versions}:${hash}`;
};

const getNamespaceConfig = (namespace, options = {}) => {
  if (options === null || typeof options !== "object") {
    throw new TypeError("Cache options must be an object.");
  }

  const config = Object.hasOwn(CACHE_NAMESPACE_CONFIG, namespace)
    ? CACHE_NAMESPACE_CONFIG[namespace]
    : {};
  const ttlSeconds =
    options.ttlSeconds ?? config.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const nullTtlSeconds =
    options.nullTtlSeconds ??
    config.nullTtlSeconds ??
    DEFAULT_NULL_TTL_SECONDS;

  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new TypeError("Cache ttlSeconds must be a positive integer.");
  }
  if (!Number.isInteger(nullTtlSeconds) || nullTtlSeconds < 0) {
    throw new TypeError("Cache nullTtlSeconds must be a non-negative integer.");
  }

  return {
    ttlSeconds,
    nullTtlSeconds,
    versionNamespaces: [...new Set([namespace, ...(config.dependencies || [])])],
  };
};

const getVersion = async (client, namespaces) => {
  const values = await client.mget(...namespaces.map(versionKey));
  if (!Array.isArray(values) || values.length !== namespaces.length) {
    throw new Error("Redis returned an invalid cache version response.");
  }

  return values
    .map((value) => {
      if (value === null) {
        return "0";
      }
      if (
        (typeof value !== "string" && typeof value !== "number") ||
        !/^\d+$/.test(String(value))
      ) {
        throw new Error("Redis returned an invalid cache version value.");
      }
      return String(value);
    })
    .join(":");
};

const readCacheEntry = async (client, key) => {
  const rawValue = await client.get(key);
  if (rawValue === null) {
    return { hit: false };
  }

  let entry = rawValue;
  if (typeof entry === "string") {
    try {
      entry = JSON.parse(entry);
    } catch {
      return { hit: false, corrupted: true };
    }
  }

  if (
    entry === null ||
    typeof entry !== "object" ||
    entry.format !== CACHE_ENTRY_FORMAT ||
    !Object.prototype.hasOwnProperty.call(entry, "value")
  ) {
    return { hit: false, corrupted: true };
  }

  return { hit: true, value: entry.value };
};

const runInFlight = (key, operation) => {
  const existing = inFlightLoads.get(key);
  if (existing) {
    return existing;
  }

  const pending = Promise.resolve()
    .then(operation)
    .finally(() => {
      if (inFlightLoads.get(key) === pending) {
        inFlightLoads.delete(key);
      }
    });

  inFlightLoads.set(key, pending);
  return pending;
};

const serializeCacheValue = (value) => {
  try {
    const normalizedValue = JSON.parse(JSON.stringify(value));
    stableSerialize(normalizedValue);
    return JSON.stringify({
      format: CACHE_ENTRY_FORMAT,
      value: normalizedValue,
    });
  } catch {
    return null;
  }
};

export const getOrSetCache = async (namespace, key, load, options = {}) => {
  if (!isValidNamespace(namespace)) {
    throw new TypeError("Cache namespace contains invalid characters.");
  }
  if (typeof load !== "function") {
    throw new TypeError("Cache loader must be a function.");
  }

  const { ttlSeconds, nullTtlSeconds, versionNamespaces } =
    getNamespaceConfig(namespace, options);
  const serializedKey = (() => {
    try {
      return stableSerialize(key);
    } catch {
      logCacheErrorOnce(
        `key:${namespace}`,
        `Cache key for namespace "${namespace}" is not serializable; bypassing cache.`
      );
      return null;
    }
  })();

  if (serializedKey === null) {
    return load();
  }

  const keyHash = hashCacheKey(serializedKey);
  const client = getRedis();
  if (!client) {
    return runInFlight(`${namespace}:disabled:${keyHash}`, () => load());
  }

  let versions;
  try {
    versions = await getVersion(client, versionNamespaces);
  } catch {
    logCacheErrorOnce(
      `version:${namespace}`,
      `Redis cache version read failed for namespace "${namespace}"; loading source instead.`
    );
    return runInFlight(`${namespace}:version-unavailable:${keyHash}`, () =>
      load()
    );
  }

  const keyForData = dataKey(namespace, versions, serializedKey);
  const inFlightKey = `${namespace}:${versions}:${keyHash}`;

  return runInFlight(inFlightKey, async () => {
    try {
      const cached = await readCacheEntry(client, keyForData);
      if (cached.hit) {
        logCacheDebug("hit", namespace);
        return cached.value;
      }
      logCacheDebug("miss", namespace);
      if (cached.corrupted) {
        logCacheErrorOnce(
          `corrupt:${namespace}`,
          `Invalid cached value found in namespace "${namespace}"; refreshing it.`
        );
      }
    } catch {
      logCacheErrorOnce(
        `read:${namespace}`,
        `Redis cache read failed for namespace "${namespace}"; loading source instead.`
      );
      return load();
    }

    const value = await load();
    if (value === undefined) {
      return value;
    }

    const serializedValue = serializeCacheValue(value);
    if (serializedValue === null) {
      logCacheErrorOnce(
        `serialize:${namespace}`,
        `Value for namespace "${namespace}" is not JSON-serializable; bypassing cache write.`
      );
      return value;
    }

    const ttl = value === null ? nullTtlSeconds : ttlSeconds;
    if (ttl === 0) {
      return value;
    }

    try {
      await client.set(keyForData, serializedValue, { ex: ttl });
    } catch {
      logCacheErrorOnce(
        `write:${namespace}`,
        `Redis cache write failed for namespace "${namespace}".`
      );
    }

    return value;
  });
};

export const invalidateCache = async (...namespaces) => {
  const uniqueNamespaces = [...new Set(namespaces)];
  if (uniqueNamespaces.length === 0) {
    return;
  }
  if (uniqueNamespaces.some((namespace) => !isValidNamespace(namespace))) {
    throw new TypeError("Cache namespaces contain invalid characters.");
  }

  const client = getRedis();
  if (!client) {
    return;
  }

  try {
    await Promise.all(
      uniqueNamespaces.map((namespace) => client.incr(versionKey(namespace)))
    );
  } catch (error) {
    logCacheErrorOnce(
      "invalidation",
      "Redis cache invalidation failed; the cache may remain stale."
    );
    throw error;
  }
};

export const invalidateMusicCaches = () =>
  invalidateCache("music-catalog");
