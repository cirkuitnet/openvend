import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/connection.dart';
import '../core/session.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';
import 'gate.dart';

/// The phone app's first screen: which server to use.
class ServerPage extends ConsumerStatefulWidget {
  const ServerPage({super.key});

  @override
  ConsumerState<ServerPage> createState() => _ServerPageState();
}

class _ServerPageState extends ConsumerState<ServerPage> {
  late final _address = TextEditingController(text: ref.read(serverUrlProvider));

  @override
  void dispose() {
    _address.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => GateForm(
    title: 'Connect to your server',
    intro: 'Enter the address you use to open OpenVend in a browser.',
    submitLabel: 'Connect',
    onSubmit: () => ref.read(sessionProvider.notifier).connect(parseServerAddress(_address.text)!),
    children: [
      Field(
        _address,
        'Server address',
        required: true,
        autofocus: true,
        hint: '192.168.1.20:2290',
        keyboard: TextInputType.url,
        validator: (v) => parseServerAddress(v) == null ? 'Enter an address, like 192.168.1.20:2290' : null,
      ),
    ],
  );
}

/// On the phone's login and setup screens: which server this is, and a way to another one.
class ServerFooter extends ConsumerWidget {
  const ServerFooter({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (kIsWeb) return const SizedBox.shrink();
    return Wrap(
      alignment: WrapAlignment.center,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Text(ref.watch(serverUrlProvider) ?? '', style: context.text.bodySmall),
        TextButton(
          onPressed: () => ref.read(sessionProvider.notifier).changeServer(),
          child: const Text('Change server'),
        ),
      ],
    );
  }
}
