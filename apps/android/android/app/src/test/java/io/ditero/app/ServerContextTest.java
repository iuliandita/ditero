package io.ditero.app;

import static org.junit.Assert.*;
import org.junit.Test;

public class ServerContextTest {
    @Test public void selectionRefusesHostsABrowserWouldRewrite() {
        for (String raw : new String[]{"https://127.1:8443", "https://2130706433", "https://0x7f.0.0.1",
                "https://0x7f000001", "https://127.0.0.01", "https://010.0.0.1", "https://1.2.3.4.5",
                "https://256.0.0.1", "https://example.1"})
            assertThrows(raw, IllegalArgumentException.class, () -> ServerContext.select(raw));
        for (String raw : new String[]{"https://127.0.0.1:8443", "https://192.168.0.10",
                "https://1.example.com", "https://0x7f.example.com"})
            assertEquals(raw, ServerContext.select(raw).origin);
        assertEquals("https://127.1", ServerContext.parse("https://127.1").origin);
    }
}
