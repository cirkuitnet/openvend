import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/push.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/states.dart';

/// On Home, once per phone: turn notifications on?
class NotificationsOffer extends ConsumerWidget {
  const NotificationsOffer({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final status = ref.watch(pushProvider).value;
    final answered = ref.watch(pushOfferProvider).value ?? true;
    if (status == null || status.options == null || status.on || answered) return const SizedBox.shrink();
    void blocked() => showMessage(
      context,
      'Your phone blocks notifications.',
      action: SnackBarAction(
        label: 'Open settings',
        onPressed: () => ref.read(pushProvider.notifier).openSettings().ignore(),
      ),
    );
    void later() => showMessage(context, 'You can turn them on later under More, Notifications.');
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Card(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 14, 12, 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                spacing: 14,
                children: [
                  Icon(Icons.notifications_active_outlined, color: context.colors.primary, size: 28),
                  Expanded(child: Text('Know right away when something sells', style: context.text.titleMedium)),
                ],
              ),
              const SizedBox(height: 8),
              Align(
                alignment: Alignment.centerRight,
                child: Wrap(
                  spacing: 4,
                  children: [
                    TextButton(
                      onPressed: () {
                        ref.read(pushOfferProvider.notifier).answered();
                        later();
                      },
                      child: const Text('Not now'),
                    ),
                    AsyncButton(
                      label: 'Turn on',
                      onPressed: () async {
                        final offer = ref.read(pushOfferProvider.notifier);
                        final on = await ref.read(pushProvider.notifier).set(sales: true, problems: true);
                        if (context.mounted) on ? showMessage(context, 'Notifications are on.') : blocked();
                        await offer.answered();
                      },
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
