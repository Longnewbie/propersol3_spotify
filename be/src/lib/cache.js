import { createHash } from "crypto";
import { Redis } from "@upstash/redis";

const CACHE_TTL_SECONDS = 60 * 60 * 24;
const CACHE_KEY_PREFIX = "propersol3";

let redis;
let redisInitialized = false;

const getRedis = () => {
  if (redisInitialized) {
    return redis;
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  redis = url && token ? new Redis({ url, token }) : null;
  redisInitialized = true;

  if (!redis) {
    console.warn(
      "Upstash cache is disabled: set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN."
    );
  }

  return redis;
};

const versionKey = (namespace) =>
  `${CACHE_KEY_PREFIX}:cache-version:${namespace}`;

const dataKey = (namespace, version, key) => {
  const hash = createHash("sha256").update(JSON.stringify(key)).digest("hex");
  return `${CACHE_KEY_PREFIX}:cache:${namespace}:${version}:${hash}`;
};

export const getOrSetCache = async (namespace, key, load) => {
  const client = getRedis();
  if (!client) {
    return load();
  }

  let version;
  try {
    version = (await client.get(versionKey("music-catalog"))) || 0;
    if (namespace === "favorite-songs") {
      version = `${version}:${(await client.get(versionKey(namespace))) || 0}`;
    }
  } catch (error) {
    console.error(`Upstash cache version read failed for ${namespace}:`, error);
    return load();
  }

  const keyForData = dataKey(namespace, version, key);
  try {
    const cachedValue = await client.get(keyForData);
    if (cachedValue !== null) {
      return typeof cachedValue === "string"
        ? JSON.parse(cachedValue)
        : cachedValue;
    }
  } catch (error) {
    console.error(`Upstash cache read failed for ${namespace}:`, error);
    return load();
  }

  const value = await load();
  if (value === null) {
    return value;
  }

  try {
    await client.set(keyForData, JSON.stringify(value), {
      ex: CACHE_TTL_SECONDS,
    });
  } catch (error) {
    console.error(`Upstash cache write failed for ${namespace}:`, error);
  }

  return value;
};

export const invalidateCache = async (...namespaces) => {
  const client = getRedis();
  if (!client) {
    return;
  }

  try {
    await Promise.all(
      namespaces.map((namespace) => client.incr(versionKey(namespace)))
    );
  } catch (error) {
    console.error("Upstash cache invalidation failed:", error);
    throw error;
  }
};

export const invalidateMusicCaches = () =>
  invalidateCache("music-catalog");
