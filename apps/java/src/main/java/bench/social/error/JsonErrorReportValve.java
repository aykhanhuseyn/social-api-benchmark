package bench.social.error;

import java.io.IOException;
import java.io.OutputStream;
import java.util.concurrent.atomic.AtomicBoolean;
import org.apache.catalina.connector.Request;
import org.apache.catalina.connector.Response;
import org.apache.catalina.valves.ErrorReportValve;
import org.apache.coyote.ActionCode;

/**
 * Tomcat host valve for errors Tomcat answers before Spring MVC runs (malformed request line or
 * header, invalid URI encoding). Writes the SPEC §2.1 JSON error body instead of Tomcat's HTML
 * page. Responses that already have a body (every error produced by the application) are left
 * alone.
 */
public final class JsonErrorReportValve extends ErrorReportValve {

    public JsonErrorReportValve() {
        setShowReport(false);
        setShowServerInfo(false);
    }

    @Override
    protected void report(Request request, Response response, Throwable throwable) {
        int status = response.getStatus();
        if (status < 400 || response.getContentWritten() > 0) {
            return;
        }
        AtomicBoolean ioAllowed = new AtomicBoolean(false);
        response.getCoyoteResponse().action(ActionCode.IS_IO_ALLOWED, ioAllowed);
        if (!ioAllowed.get()) {
            return;
        }
        String code = ErrorBodies.codeFor(status);
        if (status == 405) {
            status = 404; // SPEC: routes not listed are 404
        } else if (code.equals("internal")) {
            status = status == 503 ? 503 : 500;
        }
        byte[] body = ErrorBodies.json(code, code.replace('_', ' '));
        try {
            response.setStatus(status);
            response.setContentType("application/json");
            response.setContentLength(body.length);
            OutputStream out = response.getOutputStream();
            out.write(body);
            response.finishResponse();
        } catch (IOException | IllegalStateException e) {
            // client gone or response already committed: nothing more to do
        }
    }
}
