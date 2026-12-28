import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import 'api.dart';
import 'connection.dart';
import 'errors.dart';
import 'photo_files.dart';
import 'provider_login.dart';

sealed class SessionState {
  const SessionState();
}

/// The phone app doesn't know which server to use yet, or someone is changing it.
final class NoServer extends SessionState {
  const NoServer();
}

/// A new server: nobody has an account yet.
final class SetupRequired extends SessionState {
  const SetupRequired();
}

final class SignedOut extends SessionState {
  const SignedOut();
}

final class SignedIn extends SessionState {
  const SignedIn(this.user);
  final User user;
}

final sessionProvider = AsyncNotifierProvider<SessionNotifier, SessionState>(SessionNotifier.new);

/// The signed-in user. Only read it from screens behind the login.
final currentUserProvider = Provider<User?>(
  (ref) => switch (ref.watch(sessionProvider).value) {
    SignedIn(:final user) => user,
    _ => null,
  },
);

/// A server for testing, which only uses sandboxes and stand-ins.
final devModeProvider = Provider<bool>((ref) {
  final session = ref.watch(sessionProvider);
  return session.value is! NoServer && ref.read(sessionProvider.notifier).dev;
});

class SessionNotifier extends AsyncNotifier<SessionState> {
  /// What the server last said about itself. See [devModeProvider].
  bool dev = false;

  AuthClient get _auth => ref.read(apiProvider).auth;

  ConnectionNotifier get _connection => ref.read(connectionProvider.notifier);

  @override
  Future<SessionState> build() async {
    if (ref.watch(serverUrlProvider) == null) return const NoServer();
    final status = await _auth.getAuthStatus();
    dev = status.dev ?? false;
    if (status.setupRequired) return const SetupRequired();
    try {
      return SignedIn(await _auth.getMe());
    } on DioException catch (e) {
      if (e.response?.statusCode == 401) {
        await _connection.setToken(null);
        return const SignedOut();
      }
      rethrow;
    }
  }

  /// Use the server at [url], an origin. Throws if OpenVend doesn't answer there.
  Future<void> connect(String url) async {
    final before = ref.read(serverUrlProvider);
    await _connection.useServer(await findServer(ref, url));
    if (before != null && before != ref.read(serverUrlProvider)) unawaited(forgetPhotos());
    ref.invalidateSelf();
  }

  /// Ask for the address again. The current server stays saved until another one answers.
  void changeServer() => state = const AsyncData(NoServer());

  Future<void> setup({
    required String setupCode,
    required String name,
    required String email,
    required String password,
  }) async {
    final session = await _auth.setup(
      body: SetupRequest(setupCode: setupCode, name: name, email: email, password: password),
    );
    await _signedIn(session);
  }

  Future<void> login(String email, String password) async {
    final session = await _auth.login(
      body: LoginRequest(email: email, password: password),
    );
    await _signedIn(session);
  }

  /// In the browser this leaves the app; the server brings people back signed in, or to the login
  /// screen with the reason. The phone app gets a code back, and trades it for a session.
  Future<void> loginWithProvider(AuthStatusProvider provider, {String? from}) async {
    final url = Uri.parse(provider.loginUrl);
    if (kIsWeb) {
      final target = url.replace(queryParameters: from == null ? null : {'from': from});
      await launchUrl(target, webOnlyWindowName: '_self');
      return;
    }
    final secret = newLoginSecret();
    final back = await ref.read(loginWindowProvider)(url.replace(queryParameters: {'challenge': secret.challenge}));
    if (back == null) return;
    final code = back.queryParameters['code'];
    if (code == null) throw UserError(loginFailureText(back.queryParameters['error'] ?? 'failed', provider.name));
    final session = await _auth.redeemLoginCode(
      body: RedeemLoginCodeRequest(code: code, verifier: secret.verifier),
    );
    await _signedIn(session);
  }

  Future<void> _signedIn(Session session) async {
    await _connection.setToken(session.token);
    state = AsyncData(SignedIn(session.user));
  }

  Future<void> logout() async {
    await _auth.logout();
    await _connection.setToken(null);
    unawaited(forgetPhotos());
    state = const AsyncData(SignedOut());
  }

  void userChanged(User user) => state = AsyncData(SignedIn(user));

  /// The server stopped accepting our session (expired, or the password was reset).
  void expired() {
    if (state.value is! SignedIn) return;
    _connection.setToken(null).ignore();
    state = const AsyncData(SignedOut());
  }
}
