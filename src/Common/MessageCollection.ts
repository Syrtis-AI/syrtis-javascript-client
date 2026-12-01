import type Message from '../Entity/Message.js';

type MessageRecord = Record<string, unknown>;

export type MessageCollectionAddOptions = {
  linkBranchRequests?: boolean;
  replaceExisting?: boolean;
};

export type MessageCollectionRemoveOptions = {
  unlinkBranchRequests?: boolean;
};

export default class MessageCollection {
  private readonly messagesById = new Map<string, Message>();

  constructor(messages: Message[] = []) {
    this.addMany(messages);
  }

  get size(): number {
    return this.messagesById.size;
  }

  add(message: Message, options: MessageCollectionAddOptions = {}): boolean {
    const { linkBranchRequests = false, replaceExisting = false } = options;
    const id = MessageCollection.getMessageId(message);

    if (!id) {
      return false;
    }

    if (!replaceExisting && this.messagesById.has(id)) {
      return false;
    }

    this.messagesById.set(id, message);

    if (linkBranchRequests) {
      this.linkWithPreviousRequest(message);
    }

    return true;
  }

  addMany(messages: Message[], options: MessageCollectionAddOptions = {}): number {
    let count = 0;
    for (const message of messages) {
      if (this.add(message, options)) {
        count += 1;
      }
    }

    return count;
  }

  clear(): void {
    this.messagesById.clear();
  }

  hasId(id: string): boolean {
    return this.messagesById.has(id);
  }

  getById(id: string): Message | null {
    return this.messagesById.get(id) ?? null;
  }

  toArray(): Message[] {
    return Array.from(this.messagesById.values());
  }

  toSortedArray(): Message[] {
    return this.toArray().sort((left, right) => MessageCollection.compareMessages(left, right));
  }

  getLastMessage(): Message | null {
    const sorted = this.toSortedArray();
    return sorted.length > 0 ? (sorted[sorted.length - 1] ?? null) : null;
  }

  getMessagesByRequestId(requestId: string): Message[] {
    const matches: Message[] = [];
    for (const message of this.messagesById.values()) {
      if (MessageCollection.getRequestId(message) === requestId) {
        matches.push(message);
      }
    }

    return matches;
  }

  findPreviousRequestMessages(message: Message): Message[] {
    const previousRequestId = MessageCollection.getPreviousRequestId(message);
    if (!previousRequestId) {
      return [];
    }

    return this.getMessagesByRequestId(previousRequestId);
  }

  isInBranch(message: Message): boolean {
    const existingMessages = this.toArray();
    if (existingMessages.length === 0) {
      return true;
    }

    const messageRequestId = MessageCollection.getRequestId(message);
    const previousRequestId = MessageCollection.getPreviousRequestId(message);

    if (!messageRequestId && !previousRequestId) {
      return false;
    }

    for (const existingMessage of existingMessages) {
      const existingRequestId = MessageCollection.getRequestId(existingMessage);
      if (!existingRequestId) {
        continue;
      }

      if (
        (previousRequestId && existingRequestId === previousRequestId) ||
        (messageRequestId && existingRequestId === messageRequestId)
      ) {
        return true;
      }
    }

    return false;
  }

  getLastPreviousRequestMessage(message: Message): Message | null {
    const requestId = MessageCollection.getRequestId(message);
    if (!requestId) {
      return null;
    }

    const allMessages = this.toSortedArray();
    for (let index = allMessages.length - 1; index >= 0; index -= 1) {
      const candidate = allMessages[index];
      if (!candidate) {
        continue;
      }

      if (MessageCollection.getNextRequestIds(candidate).includes(requestId)) {
        return candidate;
      }
    }

    return null;
  }

  hasMultipleBranches(message: Message): boolean {
    const parent = this.getLastPreviousRequestMessage(message);
    if (!parent) {
      return false;
    }

    return MessageCollection.getNextRequestIds(parent).length > 1;
  }

  getCurrentBranchIndex(message: Message): number {
    const requestId = MessageCollection.getRequestId(message);
    if (!requestId) {
      return -1;
    }

    const parent = this.getLastPreviousRequestMessage(message);
    if (!parent) {
      return -1;
    }

    return MessageCollection.getNextRequestIds(parent).findIndex(
      (candidate) => candidate === requestId
    );
  }

  getOtherBranchRequestId(message: Message, offset: number): string | null {
    const parent = this.getLastPreviousRequestMessage(message);
    if (!parent) {
      return null;
    }

    const currentIndex = this.getCurrentBranchIndex(message);
    if (currentIndex < 0) {
      return null;
    }

    const nextRequests = MessageCollection.getNextRequestIds(parent);
    return nextRequests[currentIndex + offset] ?? null;
  }

  removeByRequestId(
    requestId: string,
    options: MessageCollectionRemoveOptions = {}
  ): Message[] {
    const { unlinkBranchRequests = false } = options;

    for (const [id, message] of this.messagesById.entries()) {
      if (MessageCollection.getRequestId(message) === requestId) {
        this.messagesById.delete(id);
      }
    }

    if (unlinkBranchRequests) {
      for (const message of this.messagesById.values()) {
        const nextRequestIds = MessageCollection.getNextRequestIds(message);
        const index = nextRequestIds.indexOf(requestId);
        if (index !== -1) {
          nextRequestIds.splice(index, 1);
        }
      }
    }

    return this.toSortedArray();
  }

  removeFrom(message: Message, options: MessageCollectionRemoveOptions = {}): Message[] {
    const startRequestId = MessageCollection.getRequestId(message);
    if (!startRequestId) {
      return this.toSortedArray();
    }

    const visitedRequestIds = new Set<string>();
    const queue: string[] = [startRequestId];

    while (queue.length > 0) {
      const requestId = queue.shift();
      if (!requestId || visitedRequestIds.has(requestId)) {
        continue;
      }

      visitedRequestIds.add(requestId);
      const branchMessages = this.getMessagesByRequestId(requestId);
      for (const branchMessage of branchMessages) {
        queue.push(...MessageCollection.getNextRequestIds(branchMessage));
      }

      this.removeByRequestId(requestId, options);
    }

    return this.toSortedArray();
  }

  private linkWithPreviousRequest(message: Message): void {
    const requestId = MessageCollection.getRequestId(message);
    if (!requestId) {
      return;
    }

    const previousRequestMessages = this.findPreviousRequestMessages(message);
    for (const existingMessage of previousRequestMessages) {
      const nextRequestIds = MessageCollection.getNextRequestIds(existingMessage);
      if (!nextRequestIds.includes(requestId)) {
        nextRequestIds.push(requestId);
      }
    }
  }

  private static compareMessages(left: Message, right: Message): number {
    const leftId = MessageCollection.getNumericId(left);
    const rightId = MessageCollection.getNumericId(right);

    if (leftId !== null && rightId !== null) {
      return leftId - rightId;
    }

    const leftDate = MessageCollection.getDateCreatedTimestamp(left);
    const rightDate = MessageCollection.getDateCreatedTimestamp(right);
    if (leftDate !== null && rightDate !== null) {
      return leftDate - rightDate;
    }

    const leftKey = MessageCollection.getMessageId(left) ?? '';
    const rightKey = MessageCollection.getMessageId(right) ?? '';
    return leftKey.localeCompare(rightKey);
  }

  private static getNumericId(message: Message): number | null {
    const value = MessageCollection.getRecord(message)?.id;
    return typeof value === 'number' ? value : null;
  }

  // What a message is known by: its id — named `secureId` by the 2025 api.
  private static getMessageId(message: Message): string | null {
    const record = MessageCollection.getRecord(message);
    return (
      MessageCollection.readString(record?.id) ?? MessageCollection.readString(record?.secureId)
    );
  }

  private static readString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  private static getRequestId(message: Message): string | null {
    const messageRecord = MessageCollection.getRecord(message);
    if (!messageRecord) {
      return null;
    }

    // The request's id, however the payload carries it: the 2025 api's
    // `requestSecureId`, the 2026 relation (an id, or a record of one).
    const requestRelation = messageRecord.request;
    const relationRecord = MessageCollection.getRecord(requestRelation);

    return (
      MessageCollection.readString(messageRecord.requestSecureId) ??
      MessageCollection.readString(messageRecord.requestId) ??
      MessageCollection.readString(requestRelation) ??
      MessageCollection.readString(relationRecord?.id)
    );
  }

  private static getPreviousRequestId(message: Message): string | null {
    const record = MessageCollection.getRecord(message);
    const metadata = MessageCollection.getRecord(record?.metadata);

    return (
      // The 2025 api's name, then the 2026 one.
      MessageCollection.readString(record?._previousRequestSecureId) ??
      MessageCollection.readString(metadata?.previousRequestId)
    );
  }

  private static getNextRequestIds(message: Message): string[] {
    const record = MessageCollection.getRecord(message);
    const rawValue =
      record?._nextRequests ?? MessageCollection.getRecord(record?.metadata)?.nextRequests;
    if (Array.isArray(rawValue)) {
      if (rawValue.every((item) => typeof item === 'string' && item.length > 0)) {
        return rawValue as string[];
      }

      const sanitized = rawValue.filter(
        (item): item is string => typeof item === 'string' && item.length > 0
      );

      if (record) {
        record._nextRequests = sanitized;
      }

      return sanitized;
    }

    const nextRequests: string[] = [];
    if (record) {
      record._nextRequests = nextRequests;
    }
    return nextRequests;
  }

  private static getDateCreatedTimestamp(message: Message): number | null {
    const value = MessageCollection.getRecord(message)?.dateCreated;
    if (value instanceof Date) {
      return value.getTime();
    }

    if (typeof value === 'string') {
      const timestamp = Date.parse(value);
      return Number.isNaN(timestamp) ? null : timestamp;
    }

    return null;
  }

  private static getRecord(value: unknown): MessageRecord | null {
    return typeof value === 'object' && value !== null ? (value as MessageRecord) : null;
  }
}
