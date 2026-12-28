import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/session.dart';
import '../widgets/dialogs.dart';
import '../widgets/states.dart';
import 'live_sign_in.dart';

/// "Robin's Facebook", or "Robin's Facebook 2" when that is taken.
String suggestAccountName(String? userName, String marketplace, Iterable<String> taken) {
  final first = userName?.trim().split(RegExp(r'\s+')).first ?? '';
  return uniqueName(first.isEmpty ? marketplace : "$first's $marketplace", taken);
}

/// Add an account on a marketplace that OpenVend uses through a browser: name it, then sign in.
Future<void> showBrowserConnect(BuildContext context, WidgetRef ref, Marketplace marketplace) async {
  final account = await showDialog<Account>(context: context, builder: (_) => _NameDialog(marketplace));
  if (account == null || !context.mounted) return;
  final connected = await showBrowserSignIn(context, ref, account);
  if (connected || !context.mounted) return;
  // Changed their mind: don't leave an account behind that never worked.
  await attempt(context, () => ref.read(apiProvider).accounts.deleteAccount(id: account.id));
  ref.invalidate(accountsProvider);
}

/// Sign in to an account in the worker's browser. True when it is connected.
Future<bool> showBrowserSignIn(BuildContext context, WidgetRef ref, Account account) async {
  final connected =
      await showDialog<bool>(context: context, barrierDismissible: false, builder: (_) => LiveSignInDialog(account)) ??
      false;
  if (!context.mounted) return connected;
  ref
    ..invalidate(accountsProvider)
    ..invalidate(alertsProvider)
    ..invalidate(alertListProvider)
    ..invalidate(jobsProvider)
    ..invalidate(statsProvider);
  if (connected) showMessage(context, '${account.label} is connected. Importing its listings.');
  return connected;
}

class _NameDialog extends ConsumerStatefulWidget {
  const _NameDialog(this.marketplace);
  final Marketplace marketplace;

  @override
  ConsumerState<_NameDialog> createState() => _NameDialogState();
}

class _NameDialogState extends ConsumerState<_NameDialog> {
  late final _label = TextEditingController(
    text: suggestAccountName(
      ref.read(currentUserProvider)?.name,
      widget.marketplace.name,
      (ref.read(accountsProvider).value ?? const []).map((a) => a.label),
    ),
  );

  @override
  void dispose() {
    _label.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FormDialog<Account>(
    title: 'Connect ${widget.marketplace.displayName}',
    submitLabel: 'Continue',
    onSubmit: () => ref
        .read(apiProvider)
        .accounts
        .createAccount(
          body: CreateAccountRequest(marketplace: widget.marketplace.id, label: _label.text.trim()),
        ),
    children: [
      Field(_label, 'Name', required: true, autofocus: true, help: 'Shown only in OpenVend. Change it if you like.'),
      Text('Next, you sign in to ${widget.marketplace.name} right here.'),
    ],
  );
}
