import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Server } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";

const { installWebSocketHandoff, installWebSocketReceiver } = await import(
	resolve(
		"node_modules/@rocicorp/zero/out/zero-cache/src/types/websocket-handoff.js",
	)
);

// Exercise the worker boundaries in memory without sending any network traffic.
function channel() {
	const events = new EventEmitter();
	return {
		onMessageType: events.on.bind(events),
		deliver: (socket) =>
			events.emit("handoff", { message: {}, head: [] }, socket),
	};
}

test("the HTTP socket is protected before handoff starts", () => {
	const server = new Server();
	const socket = new EventEmitter();
	let protectedAtHandoff = false;
	installWebSocketHandoff(
		{},
		() => {
			protectedAtHandoff = socket.listenerCount("error") > 0;
		},
		server,
	);
	server.emit("upgrade", {}, socket, Buffer.alloc(0));
	assert.ok(protectedAtHandoff);
});

test("the upgraded socket is protected before the receiver starts", () => {
	const source = channel();
	const ws = new EventEmitter();
	ws.readyState = 1;
	ws.CLOSED = 3;
	ws.CLOSING = 2;
	let protectedAtReceive = false;
	const server = {
		handleUpgrade: (_request, _socket, _head, accept) => accept(ws),
	};
	installWebSocketReceiver(
		{},
		server,
		(socket) => {
			protectedAtReceive = socket.listenerCount("error") > 0;
		},
		source,
	);
	source.deliver(new EventEmitter());
	assert.ok(protectedAtReceive);
});

test("a missing handle skips handoff without losing the next connection", () => {
	const source = channel();
	let received = 0;
	installWebSocketHandoff(
		{},
		() => {
			received++;
		},
		source,
	);
	source.deliver(undefined);
	assert.equal(received, 0);
	source.deliver(new EventEmitter());
	assert.equal(received, 1);
});
