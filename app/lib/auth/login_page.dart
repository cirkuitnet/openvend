import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/session.dart';
import '../widgets/dialogs.dart';
import 'gate.dart';
import 'server_page.dart';

class LoginPage extends ConsumerStatefulWidget {
  const LoginPage({super.key});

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
  Widget build(BuildContext context) => GateForm(
    title: 'Log in',
    intro: 'Forgot your password? Whoever runs this server can set a new one under Users.',
    submitLabel: 'Log in',
    onSubmit: () => ref.read(sessionProvider.notifier).login(_email.text.trim(), _password.text),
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
