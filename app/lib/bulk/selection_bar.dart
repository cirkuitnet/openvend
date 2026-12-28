import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/data.dart';
import '../core/format.dart';
import '../theme.dart';
import 'list_on.dart';
import 'renew.dart';
import 'selection.dart';
import 'tags_dialog.dart';
import 'take_down.dart';

/// In place of the search while items are ticked: how many, and on a wide window what to do with them.
class SelectionBar extends ConsumerWidget {
  const SelectionBar({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final selected = ref.watch(selectedCountProvider);
    final total = ref.watch(itemsProvider(ref.watch(itemsQueryProvider))).value?.total ?? 0;
    final notifier = ref.read(selectionProvider.notifier);
    return SizedBox(
      // As high as the search, so nothing below it moves.
      height: context.isWide ? 40 : 48,
      child: Row(
        children: [
          IconButton(tooltip: 'Stop selecting', icon: const Icon(Icons.close), onPressed: notifier.clear),
          const SizedBox(width: 4),
          Expanded(
            child: Row(
              mainAxisAlignment: context.isWide ? MainAxisAlignment.start : MainAxisAlignment.spaceBetween,
              spacing: 8,
              children: [
                Flexible(
                  child: Semantics(
                    liveRegion: true,
                    child: Text(
                      '${count(selected)} selected',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: context.text.titleMedium?.copyWith(fontSize: 18),
                    ),
                  ),
                ),
                if (selected < total)
                  Flexible(
                    child: TextButton(
                      onPressed: notifier.all,
                      child: Text(
                        context.isWide ? 'Select all ${count(total)}' : 'Select all',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ),
              ],
            ),
          ),
          if (context.isWide) ...[
            const SizedBox(width: 8),
            _ListButton(enabled: selected > 0),
            const SizedBox(width: 10),
            OutlinedButton.icon(
              onPressed: selected == 0 ? null : () => takeDown(context),
              icon: const Icon(Icons.arrow_downward, size: 18),
              label: const Text('Take down'),
            ),
            if (ref.watch(canRenewProvider)) ...[
              const SizedBox(width: 10),
              OutlinedButton.icon(
                onPressed: selected == 0 ? null : () => renewSelected(context),
                icon: const Icon(Icons.autorenew, size: 18),
                label: const Text('Renew'),
              ),
            ],
            const SizedBox(width: 10),
            OutlinedButton.icon(
              onPressed: selected == 0 ? null : () => showBulkTags(context),
              icon: const Icon(Icons.label_outline, size: 18),
              label: const Text('Tags'),
            ),
          ],
        ],
      ),
    );
  }
}

class _ListButton extends ConsumerWidget {
  const _ListButton({required this.enabled});
  final bool enabled;

  @override
  Widget build(BuildContext context, WidgetRef ref) => MenuAnchor(
    alignmentOffset: const Offset(0, 8),
    style: MenuStyle(
      backgroundColor: WidgetStatePropertyAll(context.colors.surfaceContainerLowest),
      padding: const WidgetStatePropertyAll(EdgeInsets.zero),
      shape: WidgetStatePropertyAll(RoundedRectangleBorder(borderRadius: BorderRadius.circular(12))),
    ),
    menuChildren: [
      SizedBox(
        width: 340,
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: ListOn(onDone: () {}),
        ),
      ),
    ],
    builder: (_, menu, _) => FilledButton.icon(
      onPressed: enabled ? () => menu.isOpen ? menu.close() : menu.open() : null,
      icon: const Icon(Icons.arrow_upward, size: 18),
      label: const Text('List'),
    ),
  );
}

/// The same actions in place of the navigation on a phone.
class SelectionActions extends ConsumerWidget {
  const SelectionActions({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final any = ref.watch(selectedCountProvider) > 0;
    return Material(
      color: context.colors.surfaceContainerLowest,
      child: SafeArea(
        top: false,
        child: SizedBox(
          // Room for the word under the icon, in whatever size the person reads.
          height: 50 + MediaQuery.textScalerOf(context).scale(18),
          child: Row(
            children: [
              _Action(Icons.arrow_upward, 'List', any ? () => showListOn(context) : null),
              _Action(Icons.arrow_downward, 'Take down', any ? () => takeDown(context) : null),
              if (ref.watch(canRenewProvider))
                _Action(Icons.autorenew, 'Renew', any ? () => renewSelected(context) : null),
              _Action(Icons.label_outline, 'Tags', any ? () => showBulkTags(context) : null),
            ],
          ),
        ),
      ),
    );
  }
}

class _Action extends StatelessWidget {
  const _Action(this.icon, this.label, this.onTap);
  final IconData icon;
  final String label;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => Expanded(
    child: InkWell(
      onTap: onTap,
      child: Opacity(
        opacity: onTap == null ? 0.38 : 1,
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          spacing: 4,
          children: [
            Icon(icon, size: 24),
            Text(label, style: context.text.labelMedium?.copyWith(fontWeight: FontWeight.w600)),
          ],
        ),
      ),
    ),
  );
}
