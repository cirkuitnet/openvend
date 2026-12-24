import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/session.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';
import 'gate.dart';
import 'server_page.dart';

/// First run: create the admin.
class SetupPage extends ConsumerStatefulWidget {
  const SetupPage({super.key});

  @override
  ConsumerState<SetupPage> createState() => _SetupPageState();
}

class _SetupPageState extends ConsumerState<SetupPage> {
  final _code = TextEditingController();
  final _name = TextEditingController();
  final _email = TextEditingController();
  final _password = TextEditingController();

  @override
  void dispose() {
    for (final c in [_code, _name, _email, _password]) {
      c.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => GateForm(
    title: 'Set up your server',
    intro: 'Create the first account. It can add the rest of your household afterwards.',
    submitLabel: 'Create account',
    onSubmit: () => ref
        .read(sessionProvider.notifier)
        .setup(
          setupCode: _code.text.trim(),
          name: _name.text.trim(),
          email: _email.text.trim(),
          password: _password.text,
        ),
    footer: const ServerFooter(),
    children: [
      Field(
        _code,
        'Setup code',
        required: true,
        autofocus: true,
        hint: 'XXXX-XXXX',
        capitalization: TextCapitalization.characters,
        validator: (v) => v.replaceAll(RegExp(r'[\s-]'), '').length == 8 ? null : 'The code has 8 letters and digits',
      ),
      const _CodeHelp(),
      Field(
        _name,
        'Your name',
        required: true,
        autofill: const [AutofillHints.name],
        capitalization: TextCapitalization.words,
      ),
      Field(
        _email,
        'Email',
        required: true,
        keyboard: TextInputType.emailAddress,
        autofill: const [AutofillHints.username, AutofillHints.email],
        validator: emailValidator,
      ),
      PasswordField(_password, isNew: true),
    ],
  );
}

class _CodeHelp extends StatelessWidget {
  const _CodeHelp();

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.all(12),
    decoration: BoxDecoration(color: context.colors.surfaceContainerHighest, borderRadius: BorderRadius.circular(8)),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('The server prints the code to its log. Where it runs:', style: context.text.bodySmall),
        const SizedBox(height: 6),
        const SelectableText(
          'docker compose logs server',
          style: TextStyle(fontFamily: 'monospace', fontFamilyFallback: ['Menlo', 'Consolas'], fontSize: 13),
        ),
      ],
    ),
  );
}
