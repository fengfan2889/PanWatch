package com.panwatch.idea.api;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.panwatch.idea.model.Position;
import com.panwatch.idea.model.Suggestion;
import com.panwatch.idea.model.Transaction;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;

/**
 * PanWatch REST 客户端。baseUrl 形如 https://192.168.0.1/panwatch
 */
public final class PanWatchClient {

    private final HttpClient http;
    private final String baseUrl;
    private volatile String token;

    public PanWatchClient(String baseUrl, String token) {
        this.baseUrl = PanWatchSettingsUrl.normalize(baseUrl);
        this.token = token;
        this.http = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .followRedirects(HttpClient.Redirect.NORMAL)
                .build();
    }

    public void setToken(String token) {
        this.token = token;
    }

    public String getBaseUrl() {
        return baseUrl;
    }

    // ---------- 认证 ----------

    /**
     * 用用户名密码换 token，成功后客户端后续请求都带上它。
     *
     * @param username 用户名
     * @param password 密码
     * @return 服务端签发的 token
     * @throws ApiException 登录失败或响应里没有 token
     */
    public String login(String username, String password) throws ApiException {
        JsonObject body = new JsonObject();
        body.addProperty("username", username);
        body.addProperty("password", password);
        JsonElement data = post("/api/auth/login", body);
        String newToken = data != null && data.isJsonObject()
                ? optString(data.getAsJsonObject(), "token")
                : null;
        if (newToken == null || newToken.isBlank()) {
            throw new ApiException(500, "empty_token", "登录成功但没有拿到 token");
        }
        this.token = newToken;
        return newToken;
    }

    /**
     * 查询服务端是否已完成初始化（首次使用需要设置管理员）。
     *
     * @return 已初始化返回 true
     * @throws ApiException 请求失败
     */
    public boolean isInitialized() throws ApiException {
        JsonElement data = get("/api/auth/status");
        return data != null && data.isJsonObject() && optBool(data.getAsJsonObject(), "initialized");
    }

    /**
     * 探活：只关心请求能不能通，不看返回体。
     *
     * @throws ApiException 地址不可达或服务端报错
     */
    public void health() throws ApiException {
        get("/api/health");
    }

    // ---------- 业务数据 ----------

    /**
     * 拉取所有交易账户，用于工具栏的账户下拉框。
     *
     * @return 账户列表；名称为空时用「账户 id」兜底
     * @throws ApiException 请求失败
     */
    public List<Account> accounts() throws ApiException {
        JsonElement data = get("/api/accounts");
        List<Account> result = new ArrayList<>();
        if (data == null || !data.isJsonArray()) {
            return result;
        }
        for (JsonElement el : data.getAsJsonArray()) {
            if (!el.isJsonObject()) {
                continue;
            }
            JsonObject o = el.getAsJsonObject();
            Account a = new Account();
            a.id = optInt(o, "id", -1);
            a.name = optString(o, "name");
            if (a.name == null || a.name.isBlank()) {
                a.name = "账户 " + a.id;
            }
            result.add(a);
        }
        return result;
    }

    /**
     * 拉取未平仓持仓。
     *
     * @param accountId 账户 id；小于等于 0 表示全部账户
     * @return 持仓列表；后端没给现价时 currentPrice 为 0
     * @throws ApiException 请求失败
     */
    public List<Position> positions(int accountId) throws ApiException {
        StringBuilder path = new StringBuilder("/api/live-trading/positions?status=open");
        if (accountId > 0) {
            path.append("&account_id=").append(accountId);
        }
        JsonElement data = get(path.toString());
        List<Position> result = new ArrayList<>();
        if (data == null || !data.isJsonObject()) {
            return result;
        }
        JsonElement arr = data.getAsJsonObject().get("positions");
        if (arr == null || !arr.isJsonArray()) {
            return result;
        }
        for (JsonElement el : arr.getAsJsonArray()) {
            if (!el.isJsonObject()) {
                continue;
            }
            JsonObject o = el.getAsJsonObject();
            Position p = new Position();
            p.id = optLong(o, "id");
            p.accountId = optInt(o, "account_id", -1);
            p.accountName = optString(o, "account_name");
            p.stockSymbol = optString(o, "stock_symbol");
            p.stockMarket = optString(o, "stock_market");
            p.stockName = optString(o, "stock_name");
            p.quantity = optDouble(o, "quantity");
            p.costPrice = optDouble(o, "cost_price");
            p.currentPrice = optDouble(o, "current_price");
            p.unrealizedPnl = optDouble(o, "unrealized_pnl");
            p.openedAt = optString(o, "opened_at");
            result.add(p);
        }
        return result;
    }

    /**
     * 拉取某只股票的全部原始流水，按时间升序，供 FIFO/LIFO 配对使用。
     *
     * @param symbol    股票代码
     * @param accountId 账户 id；小于等于 0 表示全部账户
     * @return 成交流水列表
     * @throws ApiException 请求失败
     */
    public List<Transaction> transactions(String symbol, int accountId) throws ApiException {
        StringBuilder path = new StringBuilder("/api/live-trading/transactions?symbol=")
                .append(urlEncode(symbol));
        if (accountId > 0) {
            path.append("&account_id=").append(accountId);
        }
        JsonElement data = get(path.toString());
        List<Transaction> result = new ArrayList<>();
        if (data == null || !data.isJsonObject()) {
            return result;
        }
        JsonElement arr = data.getAsJsonObject().get("transactions");
        if (arr == null || !arr.isJsonArray()) {
            return result;
        }
        for (JsonElement el : arr.getAsJsonArray()) {
            if (!el.isJsonObject()) {
                continue;
            }
            JsonObject o = el.getAsJsonObject();
            Transaction t = new Transaction();
            t.id = optLong(o, "id");
            t.tradeDate = optString(o, "trade_date");
            t.direction = optString(o, "direction");
            t.price = optDouble(o, "price");
            t.quantity = optDouble(o, "quantity");
            t.amount = optDouble(o, "amount");
            t.fees = optDouble(o, "fees");
            t.stockName = optString(o, "stock_name");
            t.stockSymbol = optString(o, "stock_symbol");
            result.add(t);
        }
        return result;
    }

    /**
     * 批量补行情。后端持仓的 current_price 依赖调度器刷新，可能为 null，
     * 插件自己拉一次行情，保证现价/浮盈可用。
     *
     * @param positions 待补行情的持仓；无代码的会被跳过
     * @return 以股票代码为键的报价表；没拿到行情的代码不会出现在结果里
     * @throws ApiException 请求失败
     */
    public java.util.Map<String, com.panwatch.idea.model.Quote> quotes(List<Position> positions) throws ApiException {
        java.util.Map<String, com.panwatch.idea.model.Quote> result = new java.util.HashMap<>();
        if (positions == null || positions.isEmpty()) {
            return result;
        }
        JsonArray items = new JsonArray();
        for (Position p : positions) {
            if (p.stockSymbol == null || p.stockSymbol.isBlank()) {
                continue;
            }
            JsonObject item = new JsonObject();
            item.addProperty("symbol", p.stockSymbol);
            item.addProperty("market", p.stockMarket == null || p.stockMarket.isBlank() ? "CN" : p.stockMarket);
            items.add(item);
        }
        JsonObject body = new JsonObject();
        body.add("items", items);
        JsonElement data = post("/api/quotes/batch", body);
        if (data == null || !data.isJsonArray()) {
            return result;
        }
        for (JsonElement el : data.getAsJsonArray()) {
            if (!el.isJsonObject()) {
                continue;
            }
            JsonObject o = el.getAsJsonObject();
            com.panwatch.idea.model.Quote q = new com.panwatch.idea.model.Quote();
            q.symbol = optString(o, "symbol");
            q.market = optString(o, "market");
            q.name = optString(o, "name");
            q.currentPrice = optDouble(o, "current_price");
            q.changePct = optDouble(o, "change_pct");
            if (q.symbol != null) {
                result.put(q.symbol, q);
            }
        }
        return result;
    }

    /**
     * 拉取某只股票最近的 AI 建议，只取未过期的前 5 条。
     *
     * @param symbol 股票代码
     * @param market 市场标识，可为空
     * @return 建议列表，新的在前
     * @throws ApiException 请求失败
     */
    public List<Suggestion> suggestions(String symbol, String market) throws ApiException {
        String path = "/api/suggestions/" + urlEncode(symbol)
                + "?limit=5&include_expired=false"
                + (market == null || market.isBlank() ? "" : "&market=" + urlEncode(market));
        JsonElement data = get(path);
        List<Suggestion> result = new ArrayList<>();
        if (data == null || !data.isJsonArray()) {
            return result;
        }
        for (JsonElement el : data.getAsJsonArray()) {
            if (!el.isJsonObject()) {
                continue;
            }
            JsonObject o = el.getAsJsonObject();
            Suggestion s = new Suggestion();
            s.id = optLong(o, "id");
            s.stockSymbol = optString(o, "stock_symbol");
            s.stockName = optString(o, "stock_name");
            s.action = optString(o, "action");
            s.actionLabel = optString(o, "action_label");
            s.signal = optString(o, "signal");
            s.reason = optString(o, "reason");
            s.aiResponse = optString(o, "ai_response");
            s.agentLabel = optString(o, "agent_label");
            s.createdAt = optString(o, "created_at");
            s.expired = optBool(o, "is_expired");
            result.add(s);
        }
        return result;
    }

    // ---------- HTTP ----------

    private JsonElement get(String path) throws ApiException {
        return request("GET", path, null);
    }

    private JsonElement post(String path, JsonObject body) throws ApiException {
        return request("POST", path, body);
    }

    private JsonElement request(String method, String path, JsonObject body) throws ApiException {
        HttpRequest.Builder builder = HttpRequest.newBuilder()
                .uri(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(30))
                .header("Accept", "application/json");
        if (token != null && !token.isBlank()) {
            builder.header("Authorization", "Bearer " + token);
        }
        if ("POST".equals(method)) {
            String payload = body == null ? "{}" : body.toString();
            builder.header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(payload, StandardCharsets.UTF_8));
        } else {
            builder.GET();
        }

        HttpResponse<String> response;
        try {
            response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw ApiException.network("请求被中断");
        } catch (Exception e) {
            throw ApiException.network("无法连接 " + baseUrl + "：" + e.getMessage());
        }

        String text = response.body();
        int status = response.statusCode();
        if (text == null || text.isBlank()) {
            if (status >= 200 && status < 300) {
                return null;
            }
            throw new ApiException(status, "http_" + status, "HTTP " + status);
        }

        JsonObject root;
        try {
            JsonElement parsed = JsonParser.parseString(text);
            if (!parsed.isJsonObject()) {
                throw new ApiException(status, "bad_response", "响应不是 JSON 对象");
            }
            root = parsed.getAsJsonObject();
        } catch (ApiException e) {
            throw e;
        } catch (Exception e) {
            if (status == 401 || status == 403) {
                throw new ApiException(status, "auth_required", "登录已过期，请重新登录");
            }
            throw new ApiException(status, "bad_response", "无法解析响应（HTTP " + status + "）");
        }

        // 登录等非业务接口只有 code 字段、没有 success；兼容两种响应包，避免误判为失败
        boolean success = root.has("success")
                ? optBool(root, "success")
                : status >= 200 && status < 300 && optInt(root, "code", 0) == 0;
        if (!success) {
            String message = optString(root, "message");
            if (message == null || message.isBlank()) {
                message = "HTTP " + status;
            }
            throw new ApiException(status, optString(root, "error_code"), message);
        }
        return root.get("data");
    }

    private static String urlEncode(String value) {
        return java.net.URLEncoder.encode(value == null ? "" : value, StandardCharsets.UTF_8);
    }

    static String optString(JsonObject o, String key) {
        JsonElement el = o.get(key);
        return el == null || el.isJsonNull() ? null : el.getAsString();
    }

    static double optDouble(JsonObject o, String key) {
        JsonElement el = o.get(key);
        if (el == null || el.isJsonNull()) {
            return 0d;
        }
        try {
            return el.getAsDouble();
        } catch (Exception e) {
            return 0d;
        }
    }

    static int optInt(JsonObject o, String key, int fallback) {
        JsonElement el = o.get(key);
        if (el == null || el.isJsonNull()) {
            return fallback;
        }
        try {
            return el.getAsInt();
        } catch (Exception e) {
            return fallback;
        }
    }

    static long optLong(JsonObject o, String key) {
        JsonElement el = o.get(key);
        if (el == null || el.isJsonNull()) {
            return 0L;
        }
        try {
            return el.getAsLong();
        } catch (Exception e) {
            return 0L;
        }
    }

    static boolean optBool(JsonObject o, String key) {
        JsonElement el = o.get(key);
        return el != null && !el.isJsonNull() && el.getAsBoolean();
    }

    /** 避免与 settings 包互相依赖的小工具 */
    private static final class PanWatchSettingsUrl {
        static String normalize(String raw) {
            if (raw == null || raw.isBlank()) {
                return "";
            }
            String url = raw.trim();
            while (url.endsWith("/")) {
                url = url.substring(0, url.length() - 1);
            }
            return url;
        }
    }

    public static final class Account {
        public int id;
        public String name;
    }
}
