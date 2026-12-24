import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/provider_login.dart';
import '../core/session.dart';
import '../widgets/dialogs.dart';
import '../widgets/states.dart';
import 'gate.dart';
import 'server_page.dart';

class LoginPage extends ConsumerStatefulWidget {
  const LoginPage({super.key, this.failure, this.from});

  /// Why logging in through the provider failed, when the browser comes back from there.
  final String? failure;

  /// The screen they wanted to see.
  final String? from;

  @override
  ConsumerState<LoginPage> createState() => _LoginPageState();
}

class _LoginPageState extends ConsumerState<LoginPage> {
  final _email = TextEditingController();
  final _password = TextEditingController();

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final option = ref.watch(loginOptionProvider);
    if (option.isLoading && !option.hasValue) return const Scaffold(body: LoadingState());
    final provider = option.value;
    final failure = switch (widget.failure) {
      final reason? => loginFailureText(reason, provider?.name ?? 'the provider'),
      _ => null,
    };
    if (provider != null && !provider.passwordsAllowed) {
      return GateForm(
        title: 'Log in',
        intro: 'Use the ${provider.name} account with the email address you have here.',
        submitLabel: 'Sign in with ${provider.name}',
        onSubmit: () => _withProvider(provider),
        initialError: failure,
        footer: const ServerFooter(),
        children: const [],
      );
    }
    return GateForm(
      title: 'Log in',
      intro: 'Forgot your password? Whoever runs this server can set a new one under Users.',
      submitLabel: 'Log in',
      onSubmit: () => ref.read(sessionProvider.notifier).login(_email.text.trim(), _password.text),
      alternative: provider == null
          ? null
          : (
              label: 'Sign in with ${provider.name}',
              note: _otherAddress(provider),
              onPressed: () => _withProvider(provider),
            ),
      initialError: failure,
      footer: const ServerFooter(),
      children: [
        Field(
          _email,
          'Email',
          required: true,
          autofocus: true,
          keyboard: TextInputType.emailAddress,
          autofill: const [AutofillHints.username, AutofillHints.email],
        ),
        PasswordField(_password),
      ],
    );
  }

  Future<void> _withProvider(AuthStatusProvider provider) =>
      ref.read(sessionProvider.notifier).loginWithProvider(provider, from: widget.from);

  /// At home the web app may be open by its local address. The provider only knows the public one.
  String? _otherAddress(AuthStatusProvider provider) {
    final url = Uri.parse(provider.loginUrl);
    return kIsWeb && url.origin != Uri.base.origin ? 'Continues at ${url.authority}' : null;
  }
}
