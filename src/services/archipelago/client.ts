import { randomUUID } from "node:crypto";
import WebSocket from "ws";

export interface IApReceivedItem {
    item: number;
    location: number;
    player: number;
    flags: number;
}

export interface IApConnected {
    slot: number;
    slotData: Record<string, unknown>;
    checkedLocations: number[];
    players: { slot: number; name: string }[];
}

export interface IApClientHandlers {
    onConnected: (info: IApConnected) => void;
    onReceivedItems: (index: number, items: IApReceivedItem[]) => void;
    onRoomUpdate: (checkedLocations: number[]) => void;
    onRefused: (errors: string[]) => void;
    onText: (text: string) => void;
    onClose: () => void;
}

interface IApPacket {
    cmd: string;
    [key: string]: unknown;
}

export interface IApClientOptions {
    server: string; // "host:port", or a full ws:// or wss:// address
    slotName: string;
    password: string;
    seedName: string;
}

const ITEMS_HANDLING_ALL = 0b111;
const CLIENT_STATUS_GOAL = 30;
const GAME = "OpenWF";

/** A minimal Archipelago client: connects, reports checks and the goal, and hands received items to the server. */
export class ArchipelagoClient {
    private socket: WebSocket | undefined;
    private connected = false;
    private players: { slot: number; name: string }[] = [];

    private readonly options: IApClientOptions;
    private readonly handlers: IApClientHandlers;

    constructor(options: IApClientOptions, handlers: IApClientHandlers) {
        this.options = options;
        this.handlers = handlers;
    }

    get isConnected(): boolean {
        return this.connected;
    }

    playerName(slot: number): string {
        return this.players.find(p => p.slot == slot)?.name ?? `Player ${slot}`;
    }

    async connect(): Promise<void> {
        const urls = /^wss?:\/\//.test(this.options.server)
            ? [this.options.server]
            : [`wss://${this.options.server}`, `ws://${this.options.server}`];
        let lastError: unknown;
        for (const url of urls) {
            try {
                await this.open(url);
                return;
            } catch (e) {
                lastError = e;
            }
        }
        throw lastError instanceof Error ? lastError : new Error("Could not connect");
    }

    close(): void {
        this.socket?.removeAllListeners("close");
        this.socket?.close();
        this.connected = false;
    }

    sendLocationChecks(locations: number[]): void {
        if (locations.length) {
            this.send({ cmd: "LocationChecks", locations });
        }
    }

    sendGoal(): void {
        this.send({ cmd: "StatusUpdate", status: CLIENT_STATUS_GOAL });
    }

    private open(url: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const socket = new WebSocket(url);
            let settled = false;
            socket.once("error", err => {
                if (!settled) {
                    settled = true;
                    reject(err);
                }
            });
            socket.once("open", () => {
                settled = true;
                this.socket = socket;
                socket.on("message", data => this.onMessage(data.toString()));
                socket.on("close", () => {
                    this.connected = false;
                    this.handlers.onClose();
                });
                socket.on("error", () => {}); // a close event follows
                resolve();
            });
        });
    }

    private send(packet: IApPacket): void {
        if (this.socket?.readyState == WebSocket.OPEN) {
            this.socket.send(JSON.stringify([packet]));
        }
    }

    private onMessage(raw: string): void {
        for (const packet of JSON.parse(raw) as IApPacket[]) {
            this.onPacket(packet);
        }
    }

    private onPacket(packet: IApPacket): void {
        switch (packet.cmd) {
            case "RoomInfo": {
                if (packet.seed_name != this.options.seedName) {
                    this.handlers.onRefused([
                        `This room is for seed ${String(packet.seed_name)}, but the patch file is for seed ${this.options.seedName}`
                    ]);
                    this.close();
                    return;
                }
                this.send({
                    cmd: "Connect",
                    password: this.options.password,
                    game: GAME,
                    name: this.options.slotName,
                    uuid: randomUUID(),
                    version: { major: 0, minor: 6, build: 7, class: "Version" },
                    items_handling: ITEMS_HANDLING_ALL,
                    tags: [],
                    slot_data: true
                });
                break;
            }
            case "Connected": {
                this.connected = true;
                this.players = (packet.players as { slot: number; name: string }[]).map(p => ({
                    slot: p.slot,
                    name: p.name
                }));
                this.handlers.onConnected({
                    slot: packet.slot as number,
                    slotData: (packet.slot_data ?? {}) as Record<string, unknown>,
                    checkedLocations: (packet.checked_locations ?? []) as number[],
                    players: this.players
                });
                break;
            }
            case "ConnectionRefused":
                this.handlers.onRefused((packet.errors ?? []) as string[]);
                break;
            case "ReceivedItems":
                this.handlers.onReceivedItems(packet.index as number, packet.items as IApReceivedItem[]);
                break;
            case "RoomUpdate":
                if (packet.checked_locations) {
                    this.handlers.onRoomUpdate(packet.checked_locations as number[]);
                }
                break;
            case "PrintJSON":
                this.handlers.onText((packet.data as { text?: string }[]).map(part => part.text ?? "").join(""));
                break;
        }
    }
}
