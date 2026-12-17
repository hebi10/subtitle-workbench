package com.haebi.subtitle;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
import java.util.concurrent.TimeUnit;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Native, in-memory credential. The server verifies Google's signature and owns the ledger. */
final class TimeApi {
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private static final OkHttpClient HTTP = new OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .connectTimeout(12, TimeUnit.SECONDS).writeTimeout(90, TimeUnit.SECONDS)
            .readTimeout(300, TimeUnit.SECONDS).build();
    private static final int MAX_RESPONSE = 4 * 1024 * 1024;
    final String accountId;
    private final HttpUrl origin;
    private final long expiresAt;
    private volatile String token;

    private TimeApi(String origin, String token, long expiresAt, String accountId) {
        this.origin = HttpUrl.get(origin);
        this.token = token;
        this.expiresAt = expiresAt;
        this.accountId = accountId;
    }

    static boolean validOrigin(String origin) {
        if (origin == null || !origin.matches("https://[a-zA-Z0-9.-]+\\.[A-Za-z]{2,63}/?")) return false;
        HttpUrl url = HttpUrl.parse(origin);
        return url != null && url.isHttps() && url.port() == 443 && "/".equals(url.encodedPath());
    }

    // This checks the UI challenge and derives a candidate owner. Never activate the session
    // until /account has verified the ID token and returned the same SHA-256(sub).
    static TimeApi open(String origin, String clientId, String token, String nonce) throws Failure {
        if (!validOrigin(origin)) throw new Failure("UNAVAILABLE", 0);
        if (token == null || token.length() > 16384 || !token.matches("[\\w-]+\\.[\\w-]+\\.[\\w-]+")
                || nonce == null || nonce.isEmpty() || clientId == null || clientId.isEmpty()) {
            throw new Failure("AUTH_REQUIRED", 0);
        }
        try {
            byte[] data = Base64.getUrlDecoder().decode(token.split("\\.")[1]);
            JSONObject claims = new JSONObject(new String(data, StandardCharsets.UTF_8));
            String subject = claims.getString("sub");
            long expiration = claims.getLong("exp");
            if (subject.isEmpty() || subject.length() > 255 || !clientId.equals(claims.opt("aud"))
                    || !nonce.equals(claims.opt("nonce")) || expiration <= System.currentTimeMillis() / 1000) {
                throw new Failure("AUTH_REQUIRED", 0);
            }
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(subject.getBytes(StandardCharsets.UTF_8));
            StringBuilder owner = new StringBuilder(64);
            for (byte b : digest) {
                owner.append(Character.forDigit((b >>> 4) & 15, 16));
                owner.append(Character.forDigit(b & 15, 16));
            }
            return new TimeApi(origin, token, expiration, owner.toString());
        } catch (JSONException | IllegalArgumentException error) {
            throw new Failure("AUTH_REQUIRED", 0);
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    void invalidate() { token = null; }

    boolean active() {
        if (expiresAt <= System.currentTimeMillis() / 1000) invalidate();
        return token != null;
    }

    JSONObject post(String action, JSONObject body) throws Failure {
        if (!active()) throw new Failure("AUTH_REQUIRED", 0);
        if (action == null || !action.matches("account|purchase|start|chunk|result|cancel") || body == null) {
            throw new Failure("INVALID_REQUEST", 0);
        }
        String bearer = token;
        if (bearer == null) throw new Failure("AUTH_REQUIRED", 0);
        byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
        if (payload.length > 2 * 1024 * 1024) throw new Failure("INVALID_REQUEST", 0);
        Request request = new Request.Builder()
                .url(origin.newBuilder().addPathSegments("v1/time").addPathSegment(action).build())
                .header("Authorization", "Bearer " + bearer)
                .header("Cache-Control", "no-store")
                .post(RequestBody.create(payload, JSON)).build();
        okhttp3.Call call = HTTP.newCall(request);
        call.timeout().timeout(timeoutSeconds(action, body), TimeUnit.SECONDS);
        try (Response response = call.execute()) {
            byte[] bytes = response.peekBody(MAX_RESPONSE + 1L).bytes();
            if (bytes.length > MAX_RESPONSE) throw new Failure("INVALID_RESPONSE", response.code());
            return parseResponse(response.code(), new String(bytes, StandardCharsets.UTF_8));
        } catch (Failure failure) {
            if ("AUTH_REQUIRED".equals(failure.code)) invalidate();
            throw failure;
        } catch (IOException | RuntimeException ignored) {
            throw new Failure("NETWORK", 0);
        }
    }

    static int timeoutSeconds(String action, JSONObject body) {
        boolean ai = "chunk".equals(action) || ("start".equals(action) && "text".equals(body.opt("kind")));
        return ai ? 300 : 30;
    }

    static JSONObject parseResponse(int status, String body) throws Failure {
        if (status == 401) throw new Failure("AUTH_REQUIRED", status);
        try {
            JSONObject json = new JSONObject(body);
            if (status < 200 || status >= 300 || json.has("error")) {
                throw new Failure(json.optString("error", "UNAVAILABLE"), status);
            }
            return json;
        } catch (JSONException ignored) {
            throw new Failure("INVALID_RESPONSE", status);
        }
    }

    /** Whitelist fields rather than passing arbitrary service responses into the WebView. */
    JSONObject wallet(JSONObject response) throws Failure {
        if (!accountId.equals(response.opt("accountId"))) throw new Failure("ACCOUNT_MISMATCH", 0);
        try {
            int available = minutes(response, "availableMinutes");
            int offset = minutes(response, "refundOffsetMinutes");
            if (available > 0 && offset > 0) throw new Failure("INVALID_RESPONSE", 0);
            JSONArray history = response.getJSONArray("history");
            JSONArray safe = new JSONArray();
            for (int i = 0; i < Math.min(50, history.length()); i++) {
                JSONObject entry = history.getJSONObject(i);
                String type = entry.getString("type");
                if (!type.matches("credit|hold|spend|release|refund|adjustment")) continue;
                safe.put(new JSONObject().put("type", type).put("minutes", minutes(entry, "minutes"))
                        .put("createdAt", entry.getLong("createdAt")));
            }
            return new JSONObject().put("accountId", accountId).put("history", safe)
                    .put("salesEnabled", Boolean.TRUE.equals(response.opt("salesEnabled")))
                    .put("availableMinutes", available).put("refundOffsetMinutes", offset)
                    .put("heldMinutes", minutes(response, "heldMinutes"));
        } catch (JSONException error) {
            throw new Failure("INVALID_RESPONSE", 0);
        }
    }

    private static int minutes(JSONObject source, String field) throws Failure {
        Object number = source.opt(field);
        if (!(number instanceof Number) || ((Number) number).intValue() < 0
                || ((Number) number).intValue() != ((Number) number).doubleValue()) {
            throw new Failure("INVALID_RESPONSE", 0);
        }
        return ((Number) number).intValue();
    }

    static final class Failure extends IOException {
        final String code;
        final int status;

        Failure(String code, int status) {
            this(code, status, message(code));
        }

        private Failure(String code, int status, String text) {
            super(text == null ? message("UNAVAILABLE") : text);
            this.status = status;
            this.code = text == null ? "UNAVAILABLE" : code;
        }

        private static String message(String code) {
            switch (code) {
                case "AUTH_REQUIRED": return "Google 계정으로 다시 로그인해 주세요.";
                case "INVALID_REQUEST": return "작업 정보와 파일을 확인해 주세요.";
                case "PRODUCT_MISMATCH": return "Google Play 충전 상품을 확인할 수 없어요.";
                case "ACCOUNT_MISMATCH": return "처음 작업하거나 결제한 Google 계정으로 로그인해 주세요.";
                case "PENDING": return "Google Play에서 결제 확인 중이에요. 잠시 후 다시 확인해 주세요.";
                case "REVOKED": return "취소되거나 환불된 결제예요. Google Play 구매 내역을 확인해 주세요.";
                case "INSUFFICIENT_MINUTES": return "남은 시간이 부족해요. 시간을 충전한 뒤 다시 시작해 주세요.";
                case "CONFLICT": return "이미 처리 중인 요청이 있어요. 잠시 후 새로고침해 주세요.";
                case "EXPIRED": return "작업 시간이 만료됐어요. 사용 내역과 잔액을 확인해 주세요.";
                case "NOT_FOUND": return "해당 작업을 찾을 수 없어요.";
                case "NOT_READY": return "처리 중이에요. 잠시 후 다시 확인해 주세요.";
                case "NO_SPEECH": return "인식할 수 있는 음성이 없어요. 다른 구간이나 파일을 선택해 주세요.";
                case "UNSUPPORTED_LANGUAGE": return "선택한 원본 언어를 인식할 수 없어요. 자동 감지나 다른 언어를 선택해 주세요.";
                case "AI_FAILED": return "AI 자막 처리를 마치지 못했어요. 잠시 후 다시 시도해 주세요.";
                case "RATE_LIMITED": return "요청이 많아요. 잠시 후 다시 시도해 주세요.";
                case "NETWORK": return "서버에 연결하지 못했어요. 네트워크를 확인하고 새로고침해 주세요.";
                case "INVALID_RESPONSE": return "서버 응답을 확인할 수 없어요. 잠시 후 다시 시도해 주세요.";
                case "UNAVAILABLE": return "현재 시간 서비스를 사용할 수 없어요. 잠시 후 다시 시도해 주세요.";
                default: return null;
            }
        }

    }
}
