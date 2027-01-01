/**
 * Smart Bus AI — ESP32 Onboarding Gateway Firmware (v2.0.0)
 *
 * Role: Lightweight I/O gateway ONLY.
 *   - Does NOT run ArcFace, YOLO, or anti-spoofing on the ESP32 microcontroller.
 *   - Receives optional ticket codes over BLE GATT (or Serial fallback) and forwards
 *     them to the backend via HTTPS/Wi-Fi.
 *   - Polls GET /api/devices/<DEVICE_CODE>/commands for LED & buzzer feedback
 *     triggered by the backend AI verification pipeline:
 *       * GREEN_APPROVE -> Green LED ON + double_chirp
 *       * AMBER_REVIEW  -> Amber LED ON + triple_pulse (retry / manual conductor check)
 *       * RED_REJECT    -> Red LED ON   + long_tone
 *   - Sends POST /api/devices/<DEVICE_CODE>/ack after actuating LEDs/buzzer.
 *   - Sends periodic POST /api/devices/heartbeat health updates.
 *
 * WIRING DIAGRAM (ESP32 DevKit v1):
 *   GPIO 25 ---[220 Ohm]--->| Green LED ---> GND   (AUTO_APPROVED)
 *   GPIO 26 ---[220 Ohm]--->| Red LED   ---> GND   (REJECTED / NO_MATCH)
 *   GPIO 33 ---[220 Ohm]--->| Amber LED ---> GND   (LIVENESS_RETRY / MANUAL_REVIEW)
 *   GPIO 27 ---------------> Active/Passive Buzzer (+) ---> GND
 *
 * Optional NEO-6M GPS Module (UART2):
 *   NEO-6M VCC ---> 3.3V (or 5V if board has regulator)
 *   NEO-6M GND ---> GND
 *   NEO-6M TX  ---> ESP32 GPIO 16 (RX2)
 *   NEO-6M RX  ---> ESP32 GPIO 17 (TX2)
 *
 * SECURITY:
 *   Replace placeholder Wi-Fi & device credentials locally BEFORE flashing.
 *   Never commit real passwords or device API keys to version control.
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>

// ---- Hardware Pin Definitions ----
const int PIN_LED_GREEN = 25;
const int PIN_LED_RED   = 26;
const int PIN_LED_AMBER = 33;
const int PIN_BUZZER    = 27;

// ---- Configuration Placeholders (replace locally before flashing) ----
const char* WIFI_SSID     = "YOUR_BUS_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_BUS_WIFI_PASSWORD";
const char* API_BASE_URL  = "https://YOUR_BACKEND_HOST";
const char* DEVICE_CODE   = "ESP32-378-01";
const char* DEVICE_KEY    = "REPLACE_WITH_PROVISIONED_DEVICE_KEY";
const char* BUS_CODE      = "DEMO-378-01";
const char* ROUTE_CODE    = "378";

// BLE GATT UUIDs matching Passenger App simulation metadata
#define SERVICE_UUID        "0000sb37-0000-1000-8000-00805f9b34fb"
#define TICKET_CHAR_UUID    "00008001-0000-1000-8000-00805f9b34fb"

String pendingBleTicket = "";
unsigned long lastPollMs = 0;
unsigned long lastHeartbeatMs = 0;
unsigned long ledOffAtMs = 0;

void allLedsOff() {
  digitalWrite(PIN_LED_GREEN, LOW);
  digitalWrite(PIN_LED_RED, LOW);
  digitalWrite(PIN_LED_AMBER, LOW);
}

void playBuzzerPattern(const String& pattern) {
  if (pattern == "double_chirp") {
    for (int i = 0; i < 2; i++) {
      tone(PIN_BUZZER, 2200, 90);
      delay(130);
    }
    noTone(PIN_BUZZER);
  } else if (pattern == "triple_pulse") {
    for (int i = 0; i < 3; i++) {
      tone(PIN_BUZZER, 1400, 100);
      delay(150);
    }
    noTone(PIN_BUZZER);
  } else if (pattern == "long_tone") {
    tone(PIN_BUZZER, 650, 500);
    delay(520);
    noTone(PIN_BUZZER);
  }
}

void applyFeedback(const String& ledColor, const String& buzzerPattern) {
  allLedsOff();
  if (ledColor == "green") {
    digitalWrite(PIN_LED_GREEN, HIGH);
  } else if (ledColor == "red") {
    digitalWrite(PIN_LED_RED, HIGH);
  } else if (ledColor == "amber") {
    digitalWrite(PIN_LED_AMBER, HIGH);
  }
  playBuzzerPattern(buzzerPattern);
  ledOffAtMs = millis() + 2500;
}

class TicketCharCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* pChar) override {
    String val = pChar->getValue().c_str();
    val.trim();
    if (val.length() >= 4 && val.length() <= 32) {
      pendingBleTicket = val;
      Serial.println("[BLE RX] Ticket code received: " + val);
    }
  }
};

void forwardTicketCode(const String& code, const String& channel) {
  if (WiFi.status() != WL_CONNECTED) return;
  HTTPClient http;
  String url = String(API_BASE_URL) + "/api/devices/ticket-event";
  http.begin(url);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Code", DEVICE_CODE);
  http.addHeader("X-Device-Key", DEVICE_KEY);

  String payload = "{\"deviceCode\":\"" + String(DEVICE_CODE) +
                   "\",\"busCode\":\"" + String(BUS_CODE) +
                   "\",\"routeCode\":\"" + String(ROUTE_CODE) +
                   "\",\"ticketCode\":\"" + code +
                   "\",\"channel\":\"" + channel + "\"}";
  int status = http.POST(payload);
  Serial.printf("[HTTP] ticket-event -> %d\n", status);
  http.end();
}

void sendHeartbeat() {
  if (WiFi.status() != WL_CONNECTED) return;
  HTTPClient http;
  String url = String(API_BASE_URL) + "/api/devices/heartbeat";
  http.begin(url);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Code", DEVICE_CODE);
  http.addHeader("X-Device-Key", DEVICE_KEY);

  String payload = "{\"deviceCode\":\"" + String(DEVICE_CODE) +
                   "\",\"busCode\":\"" + String(BUS_CODE) +
                   "\",\"firmwareVersion\":\"2.0.0\",\"bleEnabled\":true}";
  int status = http.POST(payload);
  Serial.printf("[HTTP] heartbeat -> %d\n", status);
  http.end();
}

void ackCommand(long commandId, const String& ledColor) {
  if (WiFi.status() != WL_CONNECTED) return;
  HTTPClient http;
  String url = String(API_BASE_URL) + "/api/devices/" + String(DEVICE_CODE) + "/ack";
  http.begin(url);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Code", DEVICE_CODE);
  http.addHeader("X-Device-Key", DEVICE_KEY);

  String payload = "{\"commandId\":" + String(commandId) +
                   ",\"ledState\":\"" + ledColor +
                   "\",\"buzzerPlayed\":true,\"statusMessage\":\"ESP32 actuated\"}";
  int status = http.POST(payload);
  Serial.printf("[HTTP] ack %ld -> %d\n", commandId, status);
  http.end();
}

// Lightweight JSON value extractor (avoids heavy external parser for simple flat command rows)
String extractJsonString(const String& json, const String& key) {
  String needle = "\"" + key + "\":\"";
  int start = json.indexOf(needle);
  if (start < 0) return "";
  start += needle.length();
  int end = json.indexOf("\"", start);
  if (end < 0) return "";
  return json.substring(start, end);
}

long extractJsonLong(const String& json, const String& key) {
  String needle = "\"" + key + "\":";
  int start = json.indexOf(needle);
  if (start < 0) return -1;
  start += needle.length();
  int end = start;
  while (end < (int)json.length() && isDigit(json[end])) end++;
  if (end == start) return -1;
  return json.substring(start, end).toInt();
}

void pollPendingCommands() {
  if (WiFi.status() != WL_CONNECTED) return;
  HTTPClient http;
  String url = String(API_BASE_URL) + "/api/devices/" + String(DEVICE_CODE) + "/commands";
  http.begin(url);
  http.addHeader("X-Device-Code", DEVICE_CODE);
  http.addHeader("X-Device-Key", DEVICE_KEY);

  int status = http.GET();
  if (status == 200) {
    String body = http.getString();
    int pendingIdx = body.indexOf("\"pending\":[{");
    if (pendingIdx >= 0) {
      String firstObj = body.substring(pendingIdx + 11);
      long cmdId = extractJsonLong(firstObj, "id");
      String led = extractJsonString(firstObj, "ledColor");
      String buzz = extractJsonString(firstObj, "buzzerPattern");
      String cmd = extractJsonString(firstObj, "command");
      if (cmdId > 0) {
        Serial.printf("[CMD] #%ld %s (led=%s, buzz=%s)\n", cmdId, cmd.c_str(), led.c_str(), buzz.c_str());
        applyFeedback(led, buzz);
        ackCommand(cmdId, led);
      }
    }
  }
  http.end();
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_LED_GREEN, OUTPUT);
  pinMode(PIN_LED_RED, OUTPUT);
  pinMode(PIN_LED_AMBER, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  allLedsOff();

  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Connecting Wi-Fi");
  int tries = 0;
  while (WiFi.status() != WL_CONNECTED && tries < 30) {
    delay(400);
    Serial.print(".");
    tries++;
  }
  Serial.println(WiFi.status() == WL_CONNECTED ? "\nWi-Fi Connected." : "\nWi-Fi Offline (Serial fallback active).");

  BLEDevice::init(DEVICE_CODE);
  BLEServer* pServer = BLEDevice::createServer();
  BLEService* pService = pServer->createService(SERVICE_UUID);
  BLECharacteristic* pChar = pService->createCharacteristic(
    TICKET_CHAR_UUID,
    BLECharacteristic::PROPERTY_WRITE
  );
  pChar->setCallbacks(new TicketCharCallbacks());
  pService->start();
  BLEDevice::getAdvertising()->start();

  // Startup indicator chirp
  applyFeedback("green", "double_chirp");
  sendHeartbeat();
}

void loop() {
  unsigned long now = millis();

  if (ledOffAtMs > 0 && now >= ledOffAtMs) {
    allLedsOff();
    ledOffAtMs = 0;
  }

  // Handle BLE received ticket code
  if (pendingBleTicket.length() > 0) {
    String code = pendingBleTicket;
    pendingBleTicket = "";
    forwardTicketCode(code, "ble_rx");
  }

  // Optional Serial fallback for bench testing without smartphone BLE
  if (Serial.available()) {
    String line = Serial.readStringUntil('\n');
    line.trim();
    if (line.length() >= 4) {
      forwardTicketCode(line, "wifi_forward");
    }
  }

  if (now - lastPollMs >= 1500) {
    lastPollMs = now;
    pollPendingCommands();
  }

  if (now - lastHeartbeatMs >= 30000) {
    lastHeartbeatMs = now;
    sendHeartbeat();
  }
}
