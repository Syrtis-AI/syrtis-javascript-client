import AbstractApiRepository from '@wexample/js-api-entity/Common/AbstractApiRepository';
import ApiEnvelopeError from '@wexample/js-api-entity/Common/Errors/ApiEnvelopeError';
import LiveUpdatesError from '@wexample/js-api-entity/Common/Errors/LiveUpdatesError';
import LiveUpdatesConnection, {
  type LiveUpdatesConnectionStatus,
} from '@wexample/js-api-entity/Common/LiveUpdates/LiveUpdatesConnection';
import SessionSubscribeInfoDriver from '../Common/SessionSubscribeInfoDriver.js';
import type SyrtisClient from '../Common/SyrtisClient.js';
import Message from '../Entity/Message.js';
import Request from '../Entity/Request.js';
import Session from '../Entity/Session.js';
import type MessageRepository from './MessageRepository.js';
import type RequestRepository from './RequestRepository.js';

export type SessionMessagePayload = {
  content: string;
  name?: string | null;
  contentType?: string;
  stamps?: string[];
  metadata?: Record<string, unknown> | unknown[] | null;
};

export type SessionSendMessageOptions = {
  sessionId: string;
  // Single-message shortcut; content/name/contentType/... describe one message.
  content?: string | null;
  contentType?: string;
  stamps?: string[];
  name?: string | null;
  metadata?: Record<string, unknown> | unknown[] | null;
  // Additional messages sent in the same POST (same scenario request).
  // Cumulative with the content shortcut; same per-message defaults.
  messages?: SessionMessagePayload[];
  files?: File[];
  fileStamps?: Record<string, string[]>;
  parentRequestId?: string | null;
  timeZone?: string | null;
  // When true, the API waits for the whole response to be processed
  // before returning the HTTP response.
  sync?: boolean;
};

// Payload published by the API on the versioned session Mercure topic
// ({apiVersion}/entity/session/event/{id}): { event, data } where
// data is the standard 2026 API item {type, entity, metadata, relationships},
// identical to REST responses. entityType is data.type, i.e. the entity name
// (Message.entityName, Request.entityName, ...).
export type SessionLiveEvent = {
  entityType: string;
  event: string;
  data: Record<string, unknown>;
};

// Response of GET session/subscribe-info/{id}.
export type SessionSubscribeInfo = {
  hubUrl: string;
  jwt: string;
  topics: string[];
  expiresAt: string;
};

export type SessionSubscribeOptions = {
  sessionId: string;
  onMessage?: (message: Message, liveEvent: SessionLiveEvent) => void;
  onRequest?: (request: Request, liveEvent: SessionLiveEvent) => void;
  // Called for every event, including entity types without a dedicated handler.
  onEvent?: (liveEvent: SessionLiveEvent) => void;
  // Called when a live payload does not match the expected event shape, or
  // when its strict hydration fails (contract drift — error is then an
  // ApiSchemaError). Without a handler the payload is reported via
  // console.warn — a bad event is dropped, never silently, and the
  // subscription stays alive.
  onInvalidEvent?: (payload: unknown, error?: unknown) => void;
  onStatusChange?: (
    status: LiveUpdatesConnectionStatus,
    previousStatus: LiveUpdatesConnectionStatus
  ) => void;
};

export type SessionSendMessageAndWaitOptions = SessionSendMessageOptions & {
  timeoutMs?: number;
  // Predicate deciding which incoming message resolves the promise.
  isReply?: (message: Message) => boolean;
};

export type SessionFetchHistoryOptions = {
  sessionId: string;
  page?: number;
  length?: number | null;
  lastRequestId?: string | null;
  orderBy?: string | null;
  orderDirection?: 'ASC' | 'DESC' | null;
};

export type SessionCreateOptions = {
  scenarioId: string;
  title?: string | null;
};

export type SessionHistory = {
  messages: Message[];
  // Null when the API did not compute it (no length requested).
  hasMore: boolean | null;
};

export default class SessionRepository extends AbstractApiRepository<Session> {
  static getEntityType() {
    return Session;
  }

  // Creates a new session on the given scenario and returns it hydrated
  // (its id is then used for continue/history/subscribe).
  // Input validation is the API's job — payload is sent as-is.
  async createSession(options: SessionCreateOptions): Promise<Session> {
    const data = await this.post({
      endpoint: 'create',
      payload: options,
    });

    const payload = this.extractPayload(data);

    return this.createFromApiItem(this.parseApiItem(payload));
  }

  async sendMessage(options: SessionSendMessageOptions): Promise<Message[]> {
    const {
      sessionId,
      content = null,
      files = [],
      contentType,
      stamps,
      name,
      metadata,
      messages = [],
      fileStamps = {},
      parentRequestId = null,
      timeZone = null,
      sync = false,
    } = options;

    const messagePayloads = [];

    const trimmedContent = typeof content === 'string' ? content.trim() : '';
    if (trimmedContent) {
      messagePayloads.push(
        this.buildMessagePayload({
          content: trimmedContent,
          contentType,
          stamps,
          name,
          metadata,
        })
      );
    }

    for (const message of messages) {
      messagePayloads.push(this.buildMessagePayload(message));
    }

    const data = await this.client
      .requestFormDataFromJson({
        path: this.buildPath(
          `continue/${encodeURIComponent(sessionId)}${sync ? '/sync' : ''}`
        ),
        data: {
          messages: messagePayloads,
          fileStamps,
          // The 2025 api names the request answered by its old name.
          [this.isApi2025() ? 'parentRequestSecureId' : 'parentRequestId']: parentRequestId,
          timeZone: timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
        files,
      })
      .json<unknown>();

    return this.hydrateMessages(data);
  }

  protected buildMessagePayload(message: SessionMessagePayload) {
    return {
      content: message.content,
      contentType: message.contentType ?? Message.CONTENT_TYPE_CONVERSATION_MESSAGE,
      stamps: message.stamps ?? [],
      metadata: message.metadata ?? null,
      name: message.name ?? null,
    };
  }

  // Stops what the session has under way: its requests not done yet are
  // cancelled, no step more runs. How many were.
  async stopSession(sessionId: string): Promise<number> {
    const data = await this.post({
      endpoint: `stop/${encodeURIComponent(sessionId)}`,
      payload: {},
    });
    const payload = this.extractPayload(data) as Record<string, unknown>;

    return Number(payload.stopped ?? 0);
  }

  // Fetches a scoped, short-lived Mercure subscriber JWT for this session.
  async fetchSubscribeInfo(sessionId: string): Promise<SessionSubscribeInfo> {
    const data = await this.client
      .get({
        path: this.buildPath(`subscribe-info/${encodeURIComponent(sessionId)}`),
      })
      .json<unknown>();

    const payload = this.extractPayload(data) as Record<string, unknown>;

    if (
      typeof payload.hubUrl !== 'string' ||
      typeof payload.jwt !== 'string' ||
      !Array.isArray(payload.topics) ||
      !payload.topics.every((topic) => typeof topic === 'string') ||
      typeof payload.expiresAt !== 'string'
    ) {
      throw new LiveUpdatesError({
        message:
          '[syrtis] invalid subscribe-info payload: expected {hubUrl, jwt, topics[], expiresAt}.',
        code: 'ERR_LIVE_UPDATES_INVALID_SUBSCRIBE_INFO',
        context: { payload },
      });
    }

    return {
      hubUrl: payload.hubUrl,
      jwt: payload.jwt,
      topics: payload.topics as string[],
      expiresAt: payload.expiresAt,
    };
  }

  // Subscribes to the session live topic and dispatches hydrated entities.
  // With no specific configuration, a scoped subscriber JWT is fetched from
  // the API (and renewed on reconnection); mercureHubUrl/mercureJwt or a
  // custom liveUpdatesDriver on the client take precedence. Returns the
  // connection; call close() when done.
  subscribe(options: SessionSubscribeOptions): LiveUpdatesConnection {
    const client = this.client as SyrtisClient;

    const connection = new LiveUpdatesConnection({
      driver: client.hasLiveUpdatesDriver()
        ? client.getLiveUpdatesDriver()
        : new SessionSubscribeInfoDriver(this, options.sessionId),
      topics: [this.buildLiveTopic(options.sessionId)],
      onStatusChange: options.onStatusChange,
      onMessage: (payload) => {
        const reportInvalid = (error?: unknown) => {
          if (options.onInvalidEvent) {
            options.onInvalidEvent(payload, error);
          } else if (error === undefined) {
            console.warn('[syrtis] invalid live event dropped:', payload);
          } else {
            console.warn('[syrtis] invalid live event dropped:', payload, error);
          }
        };

        const liveEvent = this.parseLiveEvent(payload);
        if (!liveEvent) {
          reportInvalid();
          return;
        }

        options.onEvent?.(liveEvent);

        // data is a standard API item: same strict hydration gate as REST.
        // Types without a dedicated callback (e.g. artifact) are only
        // delivered through onEvent. A hydration failure means the live
        // contract drifted: reported, dropped, subscription kept alive.
        try {
          if (liveEvent.entityType === Message.entityName) {
            options.onMessage?.(
              (this.client.getRepository(Message) as MessageRepository).hydrateApiItem(
                liveEvent.data
              ),
              liveEvent
            );
          } else if (liveEvent.entityType === Request.entityName) {
            options.onRequest?.(
              (this.client.getRepository(Request) as RequestRepository).hydrateApiItem(
                liveEvent.data
              ),
              liveEvent
            );
          }
        } catch (error) {
          reportInvalid(error);
        }
      },
    });

    // Feeds the client-wide aggregated status (status widgets); the
    // registry drops the connection by itself once closed.
    client.getLiveUpdatesRegistry().register(connection);

    return connection;
  }

  // Sends a message without holding the HTTP response, then resolves with
  // the first live message matching isReply (default: Message.isReply).
  async sendMessageAndWaitForReply(options: SessionSendMessageAndWaitOptions): Promise<Message> {
    const { timeoutMs = 120000, isReply = Message.isReply, ...sendOptions } = options;

    return new Promise<Message>((resolve, reject) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let connection: LiveUpdatesConnection | null = null;

      const settle = (finish: () => void) => {
        settled = true;
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        connection?.close();
        finish();
      };

      connection = this.subscribe({
        sessionId: sendOptions.sessionId,
        onMessage: (message) => {
          if (!settled && isReply(message)) {
            settle(() => resolve(message));
          }
        },
      });

      timeoutHandle = setTimeout(() => {
        if (!settled) {
          settle(() =>
            reject(
              new LiveUpdatesError({
                message: `No reply received within ${timeoutMs}ms.`,
                code: 'ERR_LIVE_UPDATES_REPLY_TIMEOUT',
              })
            )
          );
        }
      }, timeoutMs);

      this.sendMessage(sendOptions).catch((error) => {
        if (!settled) {
          settle(() => reject(error));
        }
      });
    });
  }

  // Whether the client speaks the 2025 api: the one naming ids `…SecureId`.
  protected isApi2025(): boolean {
    // SyrtisClient.API_VERSION_2025_3, written here: SyrtisClient is imported
    // as a type alone, it imports the repositories.
    return (this.client as SyrtisClient).getApiVersion() === '2025-3';
  }

  protected buildLiveTopic(sessionId: string): string {
    const client = this.client as SyrtisClient;
    return `${client.getApiVersion()}/entity/session/event/${sessionId}`;
  }

  protected parseLiveEvent(payload: unknown): SessionLiveEvent | null {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return null;
    }

    const record = payload as Record<string, unknown>;
    const data = record.data;

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return null;
    }

    const entityType = (data as Record<string, unknown>).type;
    if (typeof entityType !== 'string' || !entityType) {
      return null;
    }

    return {
      entityType,
      event: typeof record.event === 'string' ? record.event : '',
      data: data as Record<string, unknown>,
    };
  }

  protected hydrateMessages(data: unknown): Message[] {
    const payload = this.extractPayload(data);
    const items = (payload as Record<string, unknown>).messages;

    if (!Array.isArray(items)) {
      throw new ApiEnvelopeError({
        message: 'Invalid API payload: missing "messages" array.',
        envelope: payload,
      });
    }

    const messageRepository = this.client.getRepository(Message) as MessageRepository;
    return messageRepository.hydrateFromApiCollection(items);
  }

  async fetchHistory(options: SessionFetchHistoryOptions): Promise<SessionHistory> {
    const {
      sessionId,
      page = 0,
      length = 50,
      lastRequestId = null,
      orderBy = null,
      orderDirection = null,
    } = options;

    const trimmedId = String(sessionId || '').trim();
    if (!trimmedId) {
      throw new Error('Session id is required.');
    }

    const searchParams: Record<string, string | number> = {
      page,
    };

    if (length !== null) {
      searchParams.length = length;
    }

    if (lastRequestId) {
      // The 2025 api names it by its old name.
      searchParams[this.isApi2025() ? 'lastRequestSecureId' : 'lastRequestId'] = lastRequestId;
    }

    if (orderBy) {
      searchParams.orderBy = orderBy;
    }

    if (orderDirection) {
      searchParams.orderDirection = orderDirection;
    }

    const data = await this.client
      .get({
        path: this.buildPath(`history/${encodeURIComponent(trimmedId)}`),
        options: { searchParams },
      })
      .json<unknown>();

    const payload = this.extractPayload(data);
    const items = this.extractItems(payload);

    const pagination = (payload as Record<string, unknown>).pagination;
    const hasMore =
      pagination &&
      typeof pagination === 'object' &&
      typeof (pagination as Record<string, unknown>).hasMore === 'boolean'
        ? ((pagination as Record<string, unknown>).hasMore as boolean)
        : null;

    const messageRepository = this.client.getRepository(Message) as MessageRepository;

    return {
      messages: messageRepository.hydrateFromApiCollection(items),
      hasMore,
    };
  }
}
