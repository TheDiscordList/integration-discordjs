/**
 * TheDiscordList integration for discord.js.
 *
 * ```ts
 * import { Client, GatewayIntentBits } from 'discord.js';
 * import { autopost } from '@thediscordlist/discord.js';
 *
 * const client = new Client({ intents: [GatewayIntentBits.Guilds] });
 * autopost(client, process.env.TDL_TOKEN);
 * client.login(process.env.DISCORD_TOKEN);
 * ```
 */
import { EventEmitter } from 'node:events';
import pkg from '../package.json' with { type: 'json' };
import { Events, GatewayIntentBits, version as discordJsVersion, type Client } from 'discord.js';

import { createApiClient, type ApiClient } from './http.js';
import {
  CommandsPublisher,
  HeartbeatPublisher,
  StatsPublisher,
  type PostResult,
  type PublisherDeps,
  type PublisherEmitter,
  type PublisherError,
  type PublisherKind,
  type RestLike,
} from './publishers.js';
import { detectTopology, type ClientLike, type Topology } from './topology.js';

export type {
  ClientLike,
  ShardReport,
  ShardStatus,
  Topology,
  TopologyKind,
} from './topology.js';
export type { Outcome, Priority } from './http.js';
export type { PostResult, PublisherError, PublisherKind } from './publishers.js';
export {
  HEARTBEAT_DEFAULT_INTERVAL_MS,
  STATS_DEBOUNCE_MS,
  STATS_INTERVAL_MS,
  STATS_MIN_GAP_MS,
} from './publishers.js';

/** This package's version, inlined from package.json at build time. */
export const version: string = pkg.version;

export const DEFAULT_BASE_URL = 'https://thediscordlist.com/api';

const LOG_PREFIX = '[@thediscordlist/discord.js]';

const DISABLED: PostResult = Object.freeze({ ok: false, status: null, skipped: 'disabled' });

export interface AutopostOptions {
  /** Discord application id. Defaults to `client.application.id`. */
  botId?: string | undefined;
  /** Default: `https://thediscordlist.com/api`. */
  baseUrl?: string | undefined;

  stats?: {
    /** Default: true. */
    enabled?: boolean | undefined;
    /** Default: {@link STATS_INTERVAL_MS}. */
    interval?: number | undefined;
    /** Trailing debounce after guildCreate/guildDelete. Default: {@link STATS_DEBOUNCE_MS}. */
    debounce?: number | undefined;
    /** Hard floor between two POSTs, never below the default. Default: {@link STATS_MIN_GAP_MS}. */
    minGap?: number | undefined;
  } | undefined;

  heartbeat?: {
    /** Default: true. */
    enabled?: boolean | undefined;
    /**
     * Starting cadence, clamped to 15–60s and retuned from the API response.
     * Default: {@link HEARTBEAT_DEFAULT_INTERVAL_MS}.
     */
    interval?: number | undefined;
  } | undefined;

  commands?: {
    /** Default: true. */
    enabled?: boolean | undefined;
    /** An empty array CLEARS the listing, so it is not sent unless asked. Default: false. */
    postEmpty?: boolean | undefined;
  } | undefined;

  /** Override when a cluster library cannot be auto-detected. */
  cluster?: { id: number; count: number } | undefined;
  /** Escape hatch for exotic topologies. */
  getServerCount?: (() => number | Promise<number>) | undefined;
}

export interface AutoposterEvents {
  posted: [{ type: PublisherKind; status: number }];
  error: [PublisherError];
  disabled: [{ type: PublisherKind; status: number | null; reason: string }];
}

export class Autoposter extends EventEmitter<AutoposterEvents> {
  private stats: StatsPublisher | undefined;
  private heartbeat: HeartbeatPublisher | undefined;
  private commands: CommandsPublisher | undefined;

  private readonly detach: Array<() => void> = [];
  private readonly warned = new Set<string>();
  private stopped = false;
  private deps: PublisherDeps | undefined;
  private heartbeatStarted = false;

  /** @internal */
  readonly emitter: PublisherEmitter = {
    posted: (payload) => this.guarded(() => this.emit('posted', payload)),
    error: (error) => this.guarded(() => this.safeEmitError(error)),
    disabled: (payload) => this.guarded(() => {
      if (!this.emit('disabled', payload)) {
        console.warn(`${LOG_PREFIX} ${payload.type} disabled: ${payload.reason} (${payload.status ?? 'no status'}).`);
      }
    }),
  };

  /** A listener runs inside a publisher, so one that throws would end its loop. */
  private guarded(emit: () => void): void {
    try {
      emit();
    } catch (error) {
      console.warn(`${LOG_PREFIX} an event listener threw:`, error);
    }
  }

  /** Node throws on an unhandled `'error'` event; a transient 502 must never kill the host. */
  private safeEmitError(error: PublisherError): void {
    if (this.listenerCount('error') > 0) this.emit('error', error);
    else console.warn(`${LOG_PREFIX} ${error.type}: ${error.message}`);
  }

  /** @internal */
  warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(`${LOG_PREFIX} ${message}`);
  }

  /** @internal */
  build(client: Client, api: ApiClient, options: AutopostOptions, botId: string): void {
    if (this.stopped) return;

    const structural = client as unknown as ClientLike;
    const topology = detectTopology(structural, options.cluster);
    if (this.deps) {
      // Built before login, when `ws.shards` was still empty. Publishers read this on every run.
      this.deps.topology = topology;
      return;
    }

    const deps: PublisherDeps = {
      api,
      client: structural,
      topology,
      botId,
      emit: this.emitter,
      onAuthFailure: () => this.stopPublishers('unauthorized'),
    };
    this.deps = deps;

    if (options.stats?.enabled !== false) {
      this.stats = new StatsPublisher(deps, {
        interval: options.stats?.interval,
        debounce: options.stats?.debounce,
        minGap: options.stats?.minGap,
        getServerCount: options.getServerCount,
      });
    }
    if (options.heartbeat?.enabled !== false) {
      this.heartbeat = new HeartbeatPublisher(deps, { interval: options.heartbeat?.interval });
    }
    if (options.commands?.enabled !== false) {
      this.commands = new CommandsPublisher(
        deps,
        client.rest as unknown as RestLike,
        { postEmpty: options.commands?.postEmpty },
      );
    }

    if (this.stats && topology.isStatsPublisher && topology.kind === 'custom' && topology.clusterCount !== 1
      && !options.getServerCount && !structural.shard && !structural.cluster) {
      this.warnOnce(
        'server-count',
        'This process does not run every shard, so its guild cache is not the bot-wide total and no stats are '
        + 'posted. Pass options.getServerCount to enable them.',
      );
    }

    this.wire(client, topology);
  }

  private wire(client: Client, topology: Topology): void {
    const emitter = client as unknown as {
      on(event: string, listener: () => void): void;
      off(event: string, listener: () => void): void;
    };
    const on = (event: string, listener: () => void): void => {
      emitter.on(event, listener);
      this.detach.push(() => emitter.off(event, listener));
    };

    if (this.stats) {
      const bump = (): void => this.stats?.onGuildChange();
      on(Events.GuildCreate, bump);
      on(Events.GuildDelete, bump);
    }

    if (this.heartbeat) {
      // A 30s cadence against a 90s grace leaves no margin during a reconnect,
      // so shard transitions beat out of band. Repeated calls coalesce.
      const beat = (): void => this.heartbeat?.beatNow();
      on(Events.ShardReady, beat);
      on(Events.ShardResume, beat);
      on(Events.ShardDisconnect, beat);
      on(Events.ShardReconnecting, beat);
    }

    if (topology.clusterCount === null) {
      this.warnOnce(
        'cluster-count',
        'Could not determine how many clusters this bot runs. Heartbeats are disabled, because '
        + 'reporting a wrong cluster_count deletes sibling clusters server-side. Pass '
        + 'options.cluster = { id, count } to enable them.',
      );
    }
  }

  /** @internal Heartbeat first: a booting bot must read "connecting", not dead. */
  startHeartbeat(): void {
    if (this.stopped || this.heartbeatStarted || !this.heartbeat) return;
    this.heartbeatStarted = true;
    this.heartbeat.start();
  }

  /** @internal */
  startAll(): void {
    if (this.stopped) return;
    this.startHeartbeat();
    this.stats?.start();
    this.commands?.start();
  }

  private stopPublishers(reason?: string): void {
    this.stats?.stop(reason);
    this.heartbeat?.stop(reason);
    this.commands?.stop(reason);
  }

  postStats(): Promise<PostResult> {
    return (!this.stopped && this.stats?.post()) || Promise.resolve(DISABLED);
  }

  postHeartbeat(): Promise<PostResult> {
    return (!this.stopped && this.heartbeat?.post()) || Promise.resolve(DISABLED);
  }

  postCommands(): Promise<PostResult> {
    return (!this.stopped && this.commands?.post()) || Promise.resolve(DISABLED);
  }

  /** Clears every timer and detaches every client listener. Not restartable. */
  stop(): void {
    this.stopped = true;
    this.stopPublishers();
    for (const off of this.detach.splice(0)) off();
  }
}

function checkIntents(client: Client, poster: Autoposter): void {
  // `client.options.intents` is a BitFieldResolvable in the types and an
  // IntentsBitField at runtime. Duck-type rather than assume either.
  const intents = (client.options as { intents?: { has?: (bit: bigint | number) => boolean } }).intents;
  if (typeof intents?.has === 'function' && !intents.has(GatewayIntentBits.Guilds)) {
    poster.warnOnce(
      'intents',
      'GatewayIntentBits.Guilds is missing. The guild cache freezes at the READY snapshot, so '
      + 'the reported server count will silently drift.',
    );
  }

  const cache = client.guilds.cache as unknown as { filter?: unknown };
  if (typeof cache.filter !== 'function') {
    poster.warnOnce(
      'guild-cache',
      'client.guilds.cache is not a Collection. A custom makeCache that evicts guilds will '
      + 'undercount both server_count and per-shard guild counts.',
    );
  }
}

/**
 * Wires a discord.js `Client` to a TheDiscordList listing.
 *
 * Safe to call before or after `login()`. With a falsy token it warns once and
 * returns an inert instance — a forgotten environment variable must never take
 * down a deploy.
 */
export function autopost(
  client: Client,
  token: string | undefined,
  options: AutopostOptions = {},
): Autoposter {
  const poster = new Autoposter();

  // Forgive a token pasted with surrounding whitespace or its "Bearer " prefix.
  const cleaned = token?.trim().replace(/^bearer\s+/i, '');
  if (!cleaned) {
    poster.warnOnce('no-token', 'No stats token supplied; auto-posting is disabled.');
    return poster;
  }

  // fetch quotes an invalid header value in its error, which would put the token in the log.
  if (/[^\x21-\x7e]/.test(cleaned)) {
    poster.warnOnce('bad-token', 'The stats token contains a space, line break or non-ASCII character; auto-posting is disabled.');
    return poster;
  }

  const api = createApiClient({
    baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
    token: cleaned,
    userAgent: `@thediscordlist/discord.js/${version} (discord.js ${discordJsVersion})`,
  });

  // discord.js has no shutdown event. A destroy closes the socket with 1000, which it treats as
  // recoverable, so the shards would read as reconnecting and keep beating for good.
  const destroy = client.destroy.bind(client);
  client.destroy = () => {
    poster.stop();
    return destroy();
  };

  // With an explicit botId the heartbeat can start before login, so a booting
  // bot reports "connecting" rather than looking dead on its status page.
  if (options.botId) {
    poster.build(client, api, options, options.botId);
    checkIntents(client, poster);
    poster.startHeartbeat();
  }

  const start = (): void => {
    const botId = options.botId ?? client.application?.id;
    if (!botId) {
      poster.warnOnce(
        'no-bot-id',
        'Could not read client.application.id. Pass options.botId with your Discord application id.',
      );
      return;
    }
    poster.build(client, api, options, botId);
    checkIntents(client, poster);
    poster.startAll();
  };

  // Always the constant. Subscribing to the literal 'ready' is what triggers
  // discord.js's own deprecation warning.
  if (client.isReady()) start();
  else client.once(Events.ClientReady, start);

  return poster;
}
