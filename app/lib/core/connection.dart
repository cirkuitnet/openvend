import 'dart:convert';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Which server this app talks to. The phone app also keeps its session token here; in the
/// browser the session is an HttpOnly cookie the server sets, so there the token stays null.
typedef Connection = ({String url, String? token});

const _configuredUrl = String.fromEnvironment('OPENVEND_URL');
const _key = 'connection';

/// Not in backups that go to another phone. (Android's key never leaves the phone.)
const _storage = FlutterSecureStorage(iOptions: IOSOptions(accessibility: KeychainAccessibility.unlocked_this_device));

/// In the browser, the server that served this page. On a phone, what was saved last time.
Future<Connection?> loadConnection() async {
  if (kIsWeb) return (url: _configuredUrl.isNotEmpty ? _configuredUrl : Uri.base.origin, token: null);
  try {
    final saved = await _storage.read(key: _key);
    if (saved != null) {
      final json = jsonDecode(saved) as Map<String, Object?>;
      return (url: json['url']! as String, token: json['token'] as String?);
    }
  } catch (_) {
    // Unreadable, for example after a restore to another phone: ask for the server again.
  }
  return _configuredUrl.isNotEmpty ? (url: _configuredUrl, token: null) : null;
}

/// Set in main(), before the first frame.
final initialConnectionProvider = Provider<Connection?>((_) => null);

final connectionProvider = NotifierProvider<ConnectionNotifier, Connection?>(ConnectionNotifier.new);

/// The server's origin, like `http://192.168.1.20:2290`. Null until someone enters it.
final serverUrlProvider = Provider<String?>((ref) => ref.watch(connectionProvider.select((c) => c?.url)));

class ConnectionNotifier extends Notifier<Connection?> {
  @override
  Connection? build() => ref.watch(initialConnectionProvider);

  /// A token only ever goes to the server that issued it.
  Future<void> useServer(String url) => _save((url: url, token: state?.url == url ? state?.token : null));

  Future<void> setToken(String? token) async {
    if (kIsWeb || state == null || state!.token == token) return;
    await _save((url: state!.url, token: token));
  }

  Future<void> _save(Connection connection) async {
    state = connection;
    await _storage.write(key: _key, value: jsonEncode({'url': connection.url, 'token': connection.token}));
  }
}

/// The origin in what someone typed, or null if it isn't an address. Without `http://` or
/// `https://` in front, addresses that only exist on a home network get HTTP, all others HTTPS.
String? parseServerAddress(String input) {
  final text = input.trim();
  if (text.isEmpty || text.contains(RegExp(r'\s'))) return null;
  final hasScheme = text.contains('://');
  final uri = Uri.tryParse(hasScheme ? text : 'http://$text');
  if (uri == null || uri.host.isEmpty || !(uri.isScheme('http') || uri.isScheme('https'))) return null;
  return (hasScheme || _isLocal(uri.host) ? uri : Uri.parse('https://$text')).origin;
}

bool _isLocal(String host) {
  if (host.contains(':')) return true; // IPv6
  try {
    final [a, b, _, _] = Uri.parseIPv4Address(host);
    return a == 10 ||
        a == 127 ||
        (a == 192 && b == 168) ||
        (a == 172 && b >= 16 && b < 32) ||
        (a == 169 && b == 254) ||
        (a == 100 && b >= 64 && b < 128); // Tailscale and other VPNs
  } on FormatException {
    return !host.contains('.') || const ['.local', '.lan', '.home', '.internal', '.home.arpa'].any(host.endsWith);
  }
}
