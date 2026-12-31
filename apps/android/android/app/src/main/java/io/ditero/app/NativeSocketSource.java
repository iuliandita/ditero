package io.ditero.app;

import java.io.IOException;
import java.net.ProtocolException;
import okhttp3.Interceptor;
import okhttp3.Response;
import okio.Buffer;
import okio.BufferedSource;
import okio.Okio;
import okio.Sink;
import okio.Socket;
import okio.Source;
import okio.Timeout;

/** Checks decrypted frame headers before OkHttp's reader buffers message payloads. */
final class NativeSocketSource implements Source {
    private static final String EXTENSIONS = "Sec-WebSocket-Extensions";
    private final BufferedSource upstream;
    private final NativeSocketFlow flow;
    private final Buffer header = new Buffer();
    private long remaining;
    private long messageBytes;

    static Response intercept(Interceptor.Chain chain) throws IOException {
        // OkHttp offers deflate automatically and inflates into an unbounded buffer. Zero
        // also supports uncompressed sockets. Keep OkHttp's upgrade, TLS and frame handling.
        Response response = chain.proceed(chain.request().newBuilder().removeHeader(EXTENSIONS).build());
        Socket upstream = response.socket();
        if (upstream == null) return response;
        if (response.header(EXTENSIONS) != null) {
            upstream.cancel();
            try (Source source = upstream.getSource(); Sink sink = upstream.getSink()) {
                throw new ProtocolException("unsolicited WebSocket extension");
            }
        }
        NativeSocketSource source = new NativeSocketSource(
                upstream.getSource(), chain.request().tag(NativeSocketFlow.class));
        return response.newBuilder().socket(new Socket() {
            @Override public Source getSource() { return source; }
            @Override public Sink getSink() { return upstream.getSink(); }
            @Override public void cancel() { upstream.cancel(); }
        }).build();
    }

    private NativeSocketSource(Source upstream, NativeSocketFlow flow) {
        this.upstream = Okio.buffer(upstream);
        this.flow = flow;
    }

    @Override public long read(Buffer sink, long byteCount) throws IOException {
        if (byteCount == 0) return 0;
        if (header.size() == 0 && remaining == 0) {
            if (upstream.exhausted()) return -1;
            readHeader();
        }
        // Do not read ahead across a frame boundary. OkHttp dispatches each complete
        // message before asking for the next header, even with buffered TLS input.
        if (header.size() != 0) return header.read(sink, byteCount);
        long read = upstream.read(sink, Math.min(remaining, byteCount));
        if (read > 0) remaining -= read;
        return read;
    }

    private void readHeader() throws IOException {
        int first = upstream.readByte() & 0xff;
        int second = upstream.readByte() & 0xff;
        header.writeByte(first).writeByte(second);
        int opcode = first & 0xf;
        // OkHttp validates the rest of the framing, including masking and reserved bits.
        // An unnegotiated compressed frame is rejected before OkHttp reads its payload.
        if ((first & 0x40) != 0) throw new ProtocolException("unexpected compressed WebSocket frame");
        long length = second & 0x7f;
        if (length == 126) {
            length = upstream.readShort() & 0xffff;
            header.writeShort((int) length);
        } else if (length == 127) {
            length = upstream.readLong();
            header.writeLong(length);
        }
        if (opcode <= 2) {
            if (length < 0 || length > NativeZeroTransport.MAX_BINARY - messageBytes) throw new TooLarge();
            messageBytes = (first & 0x80) != 0 ? 0 : messageBytes + length;
            // Pings, pongs and close frames ahead of the next data frame can still pass.
            if (flow != null && opcode != 0) flow.awaitCredit();
        }
        remaining = length;
    }

    @Override public Timeout timeout() { return upstream.timeout(); }
    @Override public void close() throws IOException { upstream.close(); }

    static final class TooLarge extends ProtocolException {
        TooLarge() {
            super("sync message too large");
        }
    }
}
