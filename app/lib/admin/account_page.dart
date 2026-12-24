import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/session.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';

class AccountPage extends ConsumerWidget {
  const AccountPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final user = ref.watch(currentUserProvider);
    return AppPage(
      title: 'Your account',
      maxWidth: 560,
      children: [
        RowsCard(
          children: [
            ListTile(
              title: Text(user?.name ?? ''),
              subtitle: Text(user?.email ?? ''),
              trailing: user?.isAdmin ?? false ? Text('Admin', style: context.text.labelLarge) : null,
            ),
          ],
        ),
        const SizedBox(height: 16),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            OutlinedButton(
              onPressed: () async {
                final done = await showDialog<bool>(context: context, builder: (_) => const _ChangePasswordDialog());
                if (done ?? false) {
                  if (context.mounted) showMessage(context, 'Password changed. Your other devices are signed out.');
                }
              },
              child: const Text('Change password'),
            ),
            AsyncButton(
              label: 'Log out',
              kind: ButtonKind.outlined,
              onPressed: () => ref.read(sessionProvider.notifier).logout(),
            ),
          ],
        ),
        const SectionTitle('About'),
        Text(
          'OpenVend is free software under the AGPL-3.0. You can read, change and share its source.',
          style: context.text.bodyMedium?.copyWith(color: context.colors.onSurfaceVariant),
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 4,
          children: [
            TextButton(
              onPressed: () => launchUrl(Uri.parse('https://github.com/cirkuitnet/openvend')),
              child: const Text('Source code'),
            ),
            TextButton(
              onPressed: () => launchUrl(ref.read(resourceProvider('/api/docs')).uri),
              child: const Text('API reference'),
            ),
            TextButton(
              onPressed: () => showLicensePage(context: context, applicationName: 'OpenVend'),
              child: const Text('Third-party licenses'),
            ),
          ],
        ),
      ],
    );
  }
}

class _ChangePasswordDialog extends ConsumerStatefulWidget {
  const _ChangePasswordDialog();

  @override
  ConsumerState<_ChangePasswordDialog> createState() => _ChangePasswordDialogState();
}

class _ChangePasswordDialogState extends ConsumerState<_ChangePasswordDialog> {
  final _current = TextEditingController();
  final _next = TextEditingController();

  @override
  void dispose() {
    _current.dispose();
    _next.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FormDialog<bool>(
    title: 'Change password',
    submitLabel: 'Change password',
    onSubmit: () async {
      await ref
          .read(apiProvider)
          .auth
          .changePassword(
            body: ChangePasswordRequest(currentPassword: _current.text, newPassword: _next.text),
          );
      return true;
    },
    children: [
      PasswordField(_current, label: 'Current password', autofocus: true),
      PasswordField(_next, label: 'New password', isNew: true),
    ],
  );
}
