package io.ditero.app;

import static org.junit.Assert.*;

import java.io.IOException;
import java.net.InetAddress;
import java.net.ProtocolException;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.Deflater;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.BufferedSink;
import okio.BufferedSource;
import okio.ByteString;
import okio.Okio;
import org.junit.Test;

public class NativeSocketSourceTest {
    private static final int LIMIT = NativeZeroTransport.MAX_BINARY;

    @Test public void oversizedTextIsRejectedFromItsHeader() throws Exception {
        oversizedFrame(0x81);
    }

    @Test public void oversizedBinaryIsRejectedFromItsHeader() throws Exception {
        oversizedFrame(0x82);
    }

    private static void oversizedFrame(int opcode) throws Exception {
        try (Peer peer = new Peer(null, false)) {
            peer.header(opcode, LIMIT + 1);
            Object failure = peer.next();
            assertTrue(failure instanceof NativeSocketSource.TooLarge);
            assertEquals(new NativeZeroTransport.SocketFailure(1006, "sync message too large"),
                    NativeZeroTransport.socketFailure((Throwable) failure));
        }
    }

    @Test public void oversizedContinuationIsRejectedAfterAnInterleavedPing() throws Exception {
        try (Peer peer = new Peer(null, false)) {
            peer.frame(0x02, new byte[LIMIT]);
            peer.frame(0x89, new byte[]{42});
            assertArrayEquals(new byte[]{42}, peer.readClientFrame(0x8a));
            peer.header(0x80, 1);
            assertTrue(peer.next() instanceof NativeSocketSource.TooLarge);
        }
    }

    @Test public void aFragmentedMessageAtTheLimitLeavesRoomForTheNextMessage() throws Exception {
        try (Peer peer = new Peer(null, false)) {
            peer.frame(0x02, new byte[LIMIT - 1]);
            peer.frame(0x80, new byte[]{1});
            ByteString message = (ByteString) ((Delivery) peer.next()).message;
            assertEquals(LIMIT, message.size());
            assertEquals(1, message.getByte(LIMIT - 1));
            peer.frame(0x81, new byte[]{'a'});
            assertEquals(new Delivery(0, "a"), peer.next());
        }
    }

    @Test public void compressedOversizedMessageCannotReachTheInflater() throws Exception {
        byte[] raw = new byte[LIMIT + 1];
        Deflater deflater = new Deflater(Deflater.DEFAULT_COMPRESSION, true);
        byte[] compressed = new byte[4096];
        deflater.setInput(raw);
        int size = deflater.deflate(compressed, 0, compressed.length, Deflater.SYNC_FLUSH);
        assertTrue(deflater.needsInput());
        deflater.end();
        assertTrue(size > 4 && size < compressed.length);
        byte[] payload = java.util.Arrays.copyOf(compressed, size - 4);
        try (Peer peer = new Peer(null, true)) {
            if (peer.offeredCompression) peer.frame(0xc2, payload);
            Object event = peer.next();
            assertTrue("expected refusal, received " + event, event instanceof ProtocolException);
            assertFalse(peer.offeredCompression);
        }
        try (Peer peer = new Peer(null, false)) {
            peer.frame(0xc2, payload);
            assertTrue(peer.next() instanceof ProtocolException);
            assertFalse(peer.offeredCompression);
        }
    }

    @Test public void slowPageReleasesOneMessageAtATimeInOrderAndAllowsPings() throws Exception {
        NativeSocketFlow flow = new NativeSocketFlow();
        try (Peer peer = new Peer(flow, false)) {
            peer.frame(0x81, new byte[]{'a'});
            Delivery first = (Delivery) peer.next();
            assertEquals("a", first.message);
            peer.frame(0x89, new byte[]{42});
            assertArrayEquals(new byte[]{42}, peer.readClientFrame(0x8a));
            peer.frame(0x82, new byte[]{2});
            peer.frame(0x81, new byte[]{'c'});
            flow.acknowledge(first.sequence + 1);
            peer.none();
            flow.acknowledge(first.sequence);
            Delivery second = (Delivery) peer.next();
            assertEquals(ByteString.of((byte) 2), second.message);
            flow.acknowledge(first.sequence);
            peer.none();
            flow.acknowledge(second.sequence);
            assertEquals("c", ((Delivery) peer.next()).message);
        }
    }

    @Test public void localCloseWakesThePausedReaderWithoutAnAcknowledgement() throws Exception {
        NativeSocketFlow flow = new NativeSocketFlow();
        try (Peer peer = new Peer(flow, false)) {
            peer.frame(0x81, new byte[]{'a'});
            assertEquals("a", ((Delivery) peer.next()).message);
            peer.frame(0x81, new byte[]{'b'});
            peer.none();
            peer.closing.set(true);
            flow.stop();
            assertTrue(peer.client.close(1000, null));
            peer.frame(0x88, peer.readClientFrame(0x88));
            assertEquals(1000, peer.next());
        }
    }

    @Test public void stalledPageClosesWith1013() throws Exception {
        try (Peer peer = new Peer(new NativeSocketFlow(50), false)) {
            peer.frame(0x81, new byte[]{'a'});
            assertEquals("a", ((Delivery) peer.next()).message);
            // The next data header is enough to start waiting for page credit.
            peer.header(0x82, 1);
            Object failure = peer.next();
            assertTrue(failure instanceof NativeSocketFlow.Stalled);
            assertEquals(new NativeZeroTransport.SocketFailure(1013, "page delivery stalled"),
                    NativeZeroTransport.socketFailure((Throwable) failure));
        }
    }

    @Test public void acknowledgementRequiresTheCapturedPageServerSessionAndHandle() throws Exception {
        Object page = new Object();
        Object server = new Object();
        Object session = new Object();
        NativeSocketFlow flow = new NativeSocketFlow(0);
        double sequence = flow.sent();
        var owner = new NativeZeroTransport.SocketDeliveryOwner(page, server, session, "live", 1);
        Map<String, Object> valid = Map.of("gen", 1.0, "body", sequence, "id", "live");
        owner.acknowledge(flow, new Object(), server, session, "live", 1, valid);
        assertThrows(NativeSocketFlow.Stalled.class, flow::awaitCredit);
        owner.acknowledge(flow, page, new Object(), session, "live", 1, valid);
        assertThrows(NativeSocketFlow.Stalled.class, flow::awaitCredit);
        owner.acknowledge(flow, page, server, new Object(), "live", 1, valid);
        assertThrows(NativeSocketFlow.Stalled.class, flow::awaitCredit);
        owner.acknowledge(flow, page, server, session, "retired", 1, valid);
        assertThrows(NativeSocketFlow.Stalled.class, flow::awaitCredit);
        owner.acknowledge(flow, page, server, session, "live", 2, valid);
        assertThrows(NativeSocketFlow.Stalled.class, flow::awaitCredit);
        for (Map<String, Object> invalid : java.util.List.of(
                Map.<String, Object>of("gen", 2.0, "body", sequence, "id", "live"),
                Map.<String, Object>of("gen", 1.0, "body", sequence, "id", "retired"))) {
            owner.acknowledge(flow, page, server, session, "live", 1, invalid);
            assertThrows(NativeSocketFlow.Stalled.class, flow::awaitCredit);
        }
        owner.acknowledge(flow, page, server, session, "live", 1, valid);
        flow.awaitCredit();
    }

    @Test public void peerCanCloseWhileThePageStillOwnsTheLastMessage() throws Exception {
        try (Peer peer = new Peer(new NativeSocketFlow(), false)) {
            peer.frame(0x81, new byte[]{'a'});
            assertEquals("a", ((Delivery) peer.next()).message);
            peer.frame(0x88, new byte[]{3, (byte) 232});
            assertArrayEquals(new byte[]{3, (byte) 232}, peer.readClientFrame(0x88));
            assertEquals(1000, peer.next());
        }
    }

    private record Delivery(long sequence, Object message) {}

    /** A loopback upgrade through the shipped OkHttp reader, with frames controlled by the test. */
    private static final class Peer implements AutoCloseable {
        final BlockingQueue<Object> events = new LinkedBlockingQueue<>();
        final AtomicBoolean closing = new AtomicBoolean();
        final Socket socket;
        final BufferedSource input;
        final BufferedSink output;
        final WebSocket client;
        final boolean offeredCompression;
        final NativeSocketFlow flow;

        Peer(NativeSocketFlow flow, boolean replyWithExtension) throws Exception {
            this.flow = flow;
            OkHttpClient http = new OkHttpClient.Builder().addInterceptor(NativeSocketSource::intercept).build();
            try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
                server.setSoTimeout(3000);
                client = http.newWebSocket(new Request.Builder().url("ws://127.0.0.1:" + server.getLocalPort())
                        .tag(NativeSocketFlow.class, flow).build(), new WebSocketListener() {
                    private void receive(Object message) {
                        if (!closing.get()) events.add(new Delivery(flow == null ? 0 : flow.sent(), message));
                    }

                    @Override public void onMessage(WebSocket ws, String text) { receive(text); }
                    @Override public void onMessage(WebSocket ws, ByteString bytes) { receive(bytes); }
                    @Override public void onClosing(WebSocket ws, int code, String reason) { ws.close(1000, null); }
                    @Override public void onClosed(WebSocket ws, int code, String reason) { events.add(code); }
                    @Override public void onFailure(WebSocket ws, Throwable err, Response response) { events.add(err); }
                });
                socket = server.accept();
            }
            socket.setSoTimeout(3000);
            input = Okio.buffer(Okio.source(socket));
            output = Okio.buffer(Okio.sink(socket));
            String key = null;
            boolean compression = false;
            for (String line; !(line = input.readUtf8LineStrict()).isEmpty();) {
                int colon = line.indexOf(':');
                if (colon < 0) continue;
                String name = line.substring(0, colon);
                if (name.equalsIgnoreCase("Sec-WebSocket-Key")) key = line.substring(colon + 1).trim();
                if (name.equalsIgnoreCase("Sec-WebSocket-Extensions")) compression = true;
            }
            assertNotNull(key);
            offeredCompression = compression;
            byte[] accept = MessageDigest.getInstance("SHA-1")
                    .digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII));
            output.writeUtf8("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
                    + "Sec-WebSocket-Accept: " + Base64.getEncoder().encodeToString(accept) + "\r\n"
                    + (replyWithExtension ? "Sec-WebSocket-Extensions: permessage-deflate\r\n" : "") + "\r\n").flush();
        }

        void header(int opcode, int length) throws IOException {
            output.writeByte(opcode);
            if (length < 126) output.writeByte(length);
            else if (length <= 65535) output.writeByte(126).writeShort(length);
            else output.writeByte(127).writeLong(length);
            output.flush();
        }

        void frame(int opcode, byte[] payload) throws IOException {
            header(opcode, payload.length);
            output.write(payload).flush();
        }

        byte[] readClientFrame(int opcode) throws IOException {
            assertEquals(opcode, input.readByte() & 0xff);
            int length = input.readByte() & 0xff;
            assertTrue(length >= 128 && length <= 253);
            byte[] mask = input.readByteArray(4);
            byte[] payload = input.readByteArray(length - 128);
            for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
            return payload;
        }

        Object next() throws InterruptedException {
            Object event = events.poll(3, TimeUnit.SECONDS);
            assertNotNull("no socket event", event);
            return event;
        }

        void none() throws InterruptedException {
            assertNull(events.poll(150, TimeUnit.MILLISECONDS));
        }

        @Override public void close() throws IOException {
            if (flow != null) flow.stop();
            client.cancel();
            socket.close();
        }
    }
}
