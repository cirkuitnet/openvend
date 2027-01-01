import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/errors.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../marketplaces/listing_field.dart';
import '../marketplaces/option_search.dart';
import '../marketplaces/special.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/states.dart';

/// "No size", or "Check category: Dresses".
String groupText(FixGroup g) {
  final field = g.field?.label.toLowerCase() ?? '';
  return switch (g.kind) {
    FixKind.photo => 'No photo',
    FixKind.price => 'No price',
    FixKind.title => 'Title too long',
    FixKind.description => 'No description',
    FixKind.field when g.toCheck => g.answer == null ? 'Check $field' : 'Check $field: ${categoryLeaf(g.answer!)}',
    FixKind.field => 'No $field',
    FixKind.item => 'Turned down',
    FixKind.mayBeUp => 'May be up',
    _ => 'Failed',
  };
}

/// One chip for each problem, with how many items have it.
class FixGroups extends ConsumerStatefulWidget {
  const FixGroups({super.key, required this.query});
  final ItemsQuery query;

  @override
  ConsumerState<FixGroups> createState() => _FixGroupsState();
}

class _FixGroupsState extends ConsumerState<FixGroups> {
  static const _few = 6;
  bool _all = false;

  @override
  Widget build(BuildContext context) {
    final groups = ref.watch(fixGroupsProvider(widget.query)).value ?? const <FixGroup>[];
    if (groups.length < 2 && ref.watch(fixFocusProvider).group == null) return const SizedBox.shrink();
    final markets = ref.watch(marketsProvider);
    final chosen = ref.watch(fixFocusProvider).group?.key;
    final several = {for (final g in groups) ?g.marketplace}.length > 1;
    // A phone has one row of them, to push sideways.
    final wide = context.isWide;
    final chips = [
      for (final (i, g) in groups.indexed)
        if (!wide || _all || i < _few || g.key == chosen)
          ChoiceChip(
            label: Text(
              [
                groupText(g),
                if (several && g.marketplace != null) 'on ${markets.name(g.marketplace!)}',
                '${g.items}',
              ].join(' '),
            ),
            selected: g.key == chosen,
            onSelected: (on) => ref.read(fixFocusProvider.notifier).show(on ? g : null),
          ),
    ];
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: wide
          ? Wrap(
              spacing: 8,
              runSpacing: 8,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                ...chips,
                if (groups.length > _few)
                  TextButton(
                    onPressed: () => setState(() => _all = !_all),
                    child: Text(_all ? 'Show fewer' : '${groups.length - _few} more'),
                  ),
              ],
            )
          : SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(spacing: 8, children: chips),
            ),
    );
  }
}

/// What settles the chosen problem for every ticked item. Only for those on screen: nobody agrees to what
/// they haven't seen.
class FixForMany extends ConsumerWidget {
  const FixForMany({super.key, required this.page, required this.loading});
  final ToFixPage page;

  /// [page] is still about something else.
  final bool loading;

  Future<void> _answer(BuildContext context, FixGroup group, List<String> ids, [ListingOption? answer]) async {
    final container = ProviderScope.containerOf(context);
    final done = await container
        .read(apiProvider)
        .toFix
        .answerForMany(
          body: AnswerForManyRequest(
            group: group.key,
            shownAt: page.shownAt,
            ids: ids,
            value: answer?.id,
            name: answer?.name,
          ),
        );
    // It stays open for those that are left.
    container.read(fixFocusProvider.notifier).settled(ids);
    refreshInventory(container.invalidate);
    if (context.mounted) showMessage(context, '${plural(done.items, 'item')} saved.');
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final focus = ref.watch(fixFocusProvider);
    final group = focus.group;
    final field = group?.field;
    if (group == null || field == null || group.kind != FixKind.field) return const SizedBox.shrink();
    final all = [for (final i in page.items) i.id];
    final ids = all.where(focus.ticked).toList();
    final n = ids.length;
    final ready = !loading && n > 0;
    return Material(
      color: Theme.of(context).scaffoldBackgroundColor,
      child: Padding(
        padding: const EdgeInsets.only(bottom: 12),
        child: Row(
          spacing: 8,
          children: [
            Checkbox(
              value: n == 0
                  ? false
                  : n == all.length
                  ? true
                  : null,
              tristate: true,
              semanticLabel: 'All',
              onChanged: loading ? null : (_) => ref.read(fixFocusProvider.notifier).tick(all, on: n < all.length),
            ),
            Expanded(child: Text(loading ? '' : '$n of ${page.total}', style: context.text.bodyLarge)),
            OutlinedButton(
              onPressed: ready
                  ? () => showDialog<void>(
                      context: context,
                      builder: (_) => AnswerDialog(
                        field: field,
                        title: '${field.label} for ${plural(n, 'item')}',
                        submitLabel: 'Set for $n',
                        find: finderFor(group.marketplace, field),
                        onSave: (answer) => _answer(context, group, ids, answer),
                      ),
                    )
                  : null,
              child: Text('${group.toCheck ? 'Change' : 'Set'} ${field.label.toLowerCase()}'),
            ),
            if (group.toCheck)
              AsyncButton(
                label: ready ? 'Confirm $n' : 'Confirm',
                onPressed: ready ? () => _answer(context, group, ids) : null,
              ),
          ],
        ),
      ),
    );
  }
}

/// One question, for one item or many.
class AnswerDialog extends StatefulWidget {
  const AnswerDialog({
    super.key,
    required this.field,
    required this.title,
    required this.onSave,
    this.value,
    this.valueName,
    this.find,
    this.submitLabel = 'Save',
  });
  final ListingField field;
  final String submitLabel;
  final String title;
  final String? value;
  final String? valueName;
  final FindOptions? find;
  final Future<void> Function(ListingOption answer) onSave;

  @override
  State<AnswerDialog> createState() => _AnswerDialogState();
}

class _AnswerDialogState extends State<AnswerDialog> {
  late ListingOption? _answer = switch (widget.value) {
    null => null,
    final id => ListingOption(id: id, name: widget.valueName ?? id),
  };

  @override
  Widget build(BuildContext context) => FormDialog<void>(
    title: widget.title,
    submitLabel: widget.submitLabel,
    onSubmit: () async {
      final answer = _answer;
      if (answer == null) throw UserError('Fill in the ${widget.field.label.toLowerCase()} first');
      await widget.onSave(answer);
    },
    children: [
      ListingFieldInput(
        widget.field,
        label: widget.field.label,
        value: _answer?.id,
        valueName: _answer?.name,
        find: widget.find,
        canClear: false,
        onChanged: (v) => setState(() => _answer = v),
      ),
    ],
  );
}
