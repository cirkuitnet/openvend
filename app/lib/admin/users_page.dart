import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/session.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';
import 'login_settings.dart';

class UsersPage extends ConsumerWidget {
  const UsersPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) => AppPage(
    title: 'Users',
    intro: 'Everyone shares one inventory. Admins can also manage users and workers.',
    actions: [
      FilledButton.icon(
        onPressed: () => showDialog<User>(context: context, builder: (_) => const _UserDialog()),
        icon: const Icon(Icons.add, size: 18),
        label: const Text('Add user'),
      ),
    ],
    children: [
      AsyncView(
        value: ref.watch(usersProvider),
        onRetry: () => ref.invalidate(usersProvider),
        builder: (users) => RowsCard(
          children: [for (final u in users) _UserRow(key: ValueKey(u.id), user: u)],
        ),
      ),
      const LoginSettingsSection(),
    ],
  );
}

class _UserRow extends ConsumerWidget {
  const _UserRow({super.key, required this.user});
  final User user;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final isMe = ref.watch(currentUserProvider)?.id == user.id;
    final provider = ref.watch(loginSettingsProvider).value?.provider?.name;
    final linked = provider != null && (user.linked ?? false);
    return ListTile(
      contentPadding: const EdgeInsets.fromLTRB(16, 4, 4, 4),
      title: Text('${user.name}${isMe ? ' (you)' : ''}'),
      subtitle: Text(linked ? '${user.email}\nSigns in with $provider' : user.email),
      trailing: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (user.isAdmin) Text('Admin', style: context.text.labelLarge),
          MenuAnchor(
            builder: (_, menu, _) => IconButton(
              tooltip: 'Options for ${user.name}',
              icon: const Icon(Icons.more_vert),
              onPressed: () => menu.isOpen ? menu.close() : menu.open(),
            ),
            menuChildren: [
              MenuItemButton(
                onPressed: () => showDialog<User>(
                  context: context,
                  builder: (_) => _UserDialog(user: user),
                ),
                child: const Text('Edit'),
              ),
              if (linked)
                MenuItemButton(
                  onPressed: () async {
                    final ok = await confirm(
                      context,
                      title: 'Disconnect the $provider account?',
                      message:
                          '${isMe ? 'You are' : '${user.name} is'} signed out everywhere. The next $provider account '
                          'with the address ${user.email} is connected instead.',
                      action: 'Disconnect',
                    );
                    if (!ok || !context.mounted) return;
                    await attempt(context, () async {
                      await ref
                          .read(apiProvider)
                          .auth
                          .updateUser(id: user.id, body: const UpdateUserRequest(unlink: true));
                      ref.invalidate(usersProvider);
                    });
                  },
                  child: Text('Disconnect $provider account'),
                ),
              if (!isMe) ...[
                MenuItemButton(
                  onPressed: () async {
                    final done = await showDialog<User>(context: context, builder: (_) => _ResetPasswordDialog(user));
                    if (done != null && context.mounted) {
                      showMessage(context, 'New password set. ${user.name} is signed out everywhere.');
                    }
                  },
                  child: const Text('Set a new password'),
                ),
                MenuItemButton(
                  onPressed: () async {
                    final ok = await confirm(
                      context,
                      title: 'Remove ${user.name}?',
                      message: 'They are signed out and can no longer log in. The inventory stays as it is.',
                      action: 'Remove user',
                      destructive: true,
                    );
                    if (!ok || !context.mounted) return;
                    await attempt(context, () async {
                      await ref.read(apiProvider).auth.deleteUser(id: user.id);
                      ref.invalidate(usersProvider);
                    });
                  },
                  child: const Text('Remove'),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

class _UserDialog extends ConsumerStatefulWidget {
  const _UserDialog({this.user});
  final User? user;

  @override
  ConsumerState<_UserDialog> createState() => _UserDialogState();
}

class _UserDialogState extends ConsumerState<_UserDialog> {
  late final _name = TextEditingController(text: widget.user?.name);
  late final _email = TextEditingController(text: widget.user?.email);
  final _password = TextEditingController();
  late bool _isAdmin = widget.user?.isAdmin ?? false;

  @override
  void dispose() {
    _name.dispose();
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  Future<User> _save() async {
    final auth = ref.read(apiProvider).auth;
    final existing = widget.user;
    final saved = existing == null
        ? await auth.createUser(
            body: CreateUserRequest(
              name: _name.text.trim(),
              email: _email.text.trim(),
              password: _password.text,
              isAdmin: _isAdmin,
            ),
          )
        : await auth.updateUser(
            id: existing.id,
            body: UpdateUserRequest(name: _name.text.trim(), email: _email.text.trim(), isAdmin: _isAdmin),
          );
    ref.invalidate(usersProvider);
    if (ref.read(currentUserProvider)?.id == saved.id) ref.read(sessionProvider.notifier).userChanged(saved);
    return saved;
  }

  @override
  Widget build(BuildContext context) => FormDialog<User>(
    title: widget.user == null ? 'Add user' : 'Edit user',
    submitLabel: widget.user == null ? 'Add user' : 'Save',
    onSubmit: _save,
    children: [
      Field(_name, 'Name', required: true, autofocus: true, capitalization: TextCapitalization.words),
      Field(_email, 'Email', required: true, keyboard: TextInputType.emailAddress, validator: emailValidator),
      if (widget.user == null) PasswordField(_password, isNew: true),
      SwitchListTile(
        contentPadding: EdgeInsets.zero,
        title: const Text('Admin'),
        subtitle: const Text('Can manage users and workers'),
        value: _isAdmin,
        onChanged: (v) => setState(() => _isAdmin = v),
      ),
    ],
  );
}

class _ResetPasswordDialog extends ConsumerStatefulWidget {
  const _ResetPasswordDialog(this.user);
  final User user;

  @override
  ConsumerState<_ResetPasswordDialog> createState() => _ResetPasswordDialogState();
}

class _ResetPasswordDialogState extends ConsumerState<_ResetPasswordDialog> {
  final _password = TextEditingController();

  @override
  void dispose() {
    _password.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FormDialog<User>(
    title: 'New password for ${widget.user.name}',
    submitLabel: 'Set password',
    onSubmit: () => ref
        .read(apiProvider)
        .auth
        .updateUser(
          id: widget.user.id,
          body: UpdateUserRequest(password: _password.text),
        ),
    children: [PasswordField(_password, label: 'New password', isNew: true, autofocus: true)],
  );
}
