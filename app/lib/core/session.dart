import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'api.dart';

sealed class SessionState {
  const SessionState();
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

class SessionNotifier extends AsyncNotifier<SessionState> {
  AuthClient get _auth => ref.read(apiProvider).auth;

  @override
  Future<SessionState> build() async {
    if ((await _auth.getAuthStatus()).setupRequired) return const SetupRequired();
    try {
      return SignedIn(await _auth.getMe());
    } on DioException catch (e) {
      if (e.response?.statusCode == 401) return const SignedOut();
      rethrow;
    }
  }

  Future<void> setup({
    required String setupCode,
    required String name,
    required String email,
    required String password,
  }) async {
    final session = await _auth.setup(
      body: SetupRequest(setupCode: setupCode, name: name, email: email, password: password),
    );
    state = AsyncData(SignedIn(session.user));
  }

  Future<void> login(String email, String password) async {
    final session = await _auth.login(
      body: LoginRequest(email: email, password: password),
    );
    state = AsyncData(SignedIn(session.user));
  }

  Future<void> logout() async {
    await _auth.logout();
    state = const AsyncData(SignedOut());
  }

  void userChanged(User user) => state = AsyncData(SignedIn(user));

  /// The server stopped accepting our session (expired, or the password was reset).
  void expired() {
    if (state.value is SignedIn) state = const AsyncData(SignedOut());
  }
}
