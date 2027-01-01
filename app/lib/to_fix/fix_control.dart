import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/errors.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../marketplaces/fill_in.dart';
import '../marketplaces/listing_field.dart';
import '../marketplaces/option_search.dart';
import '../marketplaces/special.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/photo_picker.dart';
import '../widgets/states.dart';
import 'check_dialog.dart';
import 'groups.dart';

/// What settles one problem. Saving it puts the item back in line, there is nothing else to press.
class FixControl extends ConsumerWidget {
  const FixControl({super.key, required this.item, required this.fix, required this.shownAt, this.many = false});
  final ItemToFix item;

  /// One button above the list confirms them all.
  final bool many;
  final Fix fix;
  final DateTime shownAt;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    Widget button(String label, VoidCallback onPressed) => OutlinedButton(onPressed: onPressed, child: Text(label));
    final inputWidth = context.isWide ? 200.0 : 140.0;
    return switch (fix.kind) {
      FixKind.photo => AsyncButton(
        label: 'Add photo',
        icon: Icons.photo_camera_outlined,
        kind: ButtonKind.outlined,
        onPressed: () => _addPhotos(context),
      ),
      FixKind.price => SizedBox(
        width: inputWidth,
        child: _SaveField(
          label: 'Price',
          prefix: currencySymbol(item.currency),
          keyboard: const TextInputType.numberWithOptions(decimal: true),
          formatters: [FilteringTextInputFormatter.allow(RegExp('[0-9.,]'))],
          onSave: (text) {
            final cents = parseCents(text);
            if (cents == null || cents == 0) throw const UserError('Enter an amount, like 24.50');
            return _save(context, item.id, ItemPatch(priceCents: (value: cents)));
          },
        ),
      ),
      FixKind.field when fix.suggestion != null => Wrap(
        spacing: 4,
        children: [
          if (!many)
            Semantics(
              label: '${fix.suggestion!.name}, ${item.title}',
              child: AsyncButton(
                label: 'Confirm',
                kind: ButtonKind.outlined,
                onPressed: () => _answerOne(context, null),
              ),
            ),
          IconButton(
            tooltip: 'Change ${fix.fields.first.label.toLowerCase()} of ${item.title}',
            icon: const Icon(Icons.edit_outlined),
            onPressed: () => showDialog<void>(
              context: context,
              builder: (_) => AnswerDialog(
                field: fix.fields.first,
                title: '${fix.fields.first.label} for ${item.title}',
                value: fix.suggestion!.value,
                valueName: fix.suggestion!.name,
                find: _finder(fix.fields.first),
                onSave: (answer) => _answerOne(context, answer),
              ),
            ),
          ),
        ],
      ),
      FixKind.field => SizedBox(
        width: inputWidth,
        child: switch (fix.fields.first) {
          final field when field.options.isEmpty && _finder(field) == null => _SaveField(
            label: field.label,
            onSave: (text) => _answerOne(context, ListingOption(id: text, name: text)),
          ),
          final field => ListingFieldInput(
            field,
            label: field.label,
            value: null,
            dense: true,
            find: _finder(field),
            canClear: false,
            onChanged: (answer) {
              if (answer != null) attempt(context, () => _answerOne(context, answer));
            },
          ),
        },
      ),
      FixKind.title => button(
        'Shorten',
        () => showDialog<void>(
          context: context,
          builder: (_) => _TextDialog(
            title: 'Shorter title for ${ref.read(marketsProvider).name(fix.accounts.first.marketplace)}',
            label: 'Title',
            text: fix.accounts.first.ownTitle ?? item.title,
            max: fix.titleMax,
            onSave: (text) => _save(context, item.id, _choices((_) => (title: text, details: null))),
          ),
        ),
      ),
      FixKind.description => button(
        'Describe it',
        () => showDialog<void>(
          context: context,
          builder: (_) => _TextDialog(
            title: item.title,
            label: 'Description',
            text: '',
            lines: 5,
            onSave: (text) => _save(context, item.id, ItemPatch(description: text)),
          ),
        ),
      ),
      FixKind.mayBeUp => button(
        context.isWide ? 'Check on ${ref.watch(marketsProvider).name(fix.accounts.first.marketplace)}' : 'Check',
        () => checkListing(
          context,
          itemId: item.id,
          title: fix.accounts.first.ownTitle ?? item.title,
          accountId: fix.accounts.first.accountId,
          marketplace: fix.accounts.first.marketplace,
        ),
      ),
      FixKind.item when fix.needsDetails && canFillIn(fix.accounts.first.marketplace) => button(
        'Fill in',
        () => attempt(
          context,
          () => fillInDetails(
            context,
            itemId: item.id,
            accountId: fix.accounts.first.accountId,
            marketplace: fix.accounts.first.marketplace,
          ),
        ),
      ),
      FixKind.item => button('Edit item', () => context.go('/items/${item.id}/edit')),
      _ when fix.accountUrl != null => button(
        'Open ${ref.watch(marketsProvider).name(fix.accounts.first.marketplace)}',
        () => launchUrl(Uri.parse(fix.accountUrl!), mode: LaunchMode.externalApplication),
      ),
      // "Try again" above the list covers these.
      _ => const SizedBox.shrink(),
    };
  }

  /// The same change on every account that has this problem.
  ItemPatch _choices(({String? title, PostingDetailsInput? details}) Function(FixAccount a) change) => ItemPatch(
    marketplaces: [
      for (final a in fix.accounts)
        MarketplaceChoice(
          accountId: a.accountId,
          enabled: true,
          title: switch (change(a).title) {
            null => null,
            final title => (value: title),
          },
          details: change(a).details,
        ),
    ],
  );

  FindOptions? _finder(ListingField field) => finderFor(fix.accounts.first.marketplace, field);

  /// As someone does for many: a null [answer] agrees with what is suggested.
  Future<void> _answerOne(BuildContext context, ListingOption? answer) async {
    final container = ProviderScope.containerOf(context);
    await container
        .read(apiProvider)
        .toFix
        .answerForMany(
          body: AnswerForManyRequest(
            group: fix.group,
            shownAt: shownAt,
            ids: [item.id],
            value: answer?.id,
            name: answer?.name,
          ),
        );
    container.read(fixFocusProvider.notifier).settled([item.id]);
    refreshInventory(container.invalidate);
  }

  Future<void> _addPhotos(BuildContext context) async {
    final container = ProviderScope.containerOf(context);
    final photos = await pickPhotos(context);
    try {
      for (final p in photos) {
        await uploadPhoto(container.read(dioProvider), item.id, p.bytes, p.name, p.type);
      }
    } finally {
      if (photos.isNotEmpty) refreshInventory(container.invalidate);
    }
  }
}

Future<void> _save(BuildContext context, String id, ItemPatch patch) async {
  // The row is gone as soon as the list reloads.
  final container = ProviderScope.containerOf(context);
  await container.read(apiProvider).items.updateItem(id: id, body: patch);
  refreshInventory(container.invalidate);
}

/// A field in a row. Enter saves it, and so does the button that shows up once something is typed.
class _SaveField extends StatefulWidget {
  const _SaveField({required this.label, required this.onSave, this.prefix, this.keyboard, this.formatters});
  final String label;
  final String? prefix;
  final TextInputType? keyboard;
  final List<TextInputFormatter>? formatters;
  final Future<void> Function(String text) onSave;

  @override
  State<_SaveField> createState() => _SaveFieldState();
}

class _SaveFieldState extends State<_SaveField> {
  final _text = TextEditingController();
  bool _busy = false;

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final text = _text.text.trim();
    if (_busy || text.isEmpty) return;
    setState(() => _busy = true);
    await attempt(context, () async => widget.onSave(text));
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: _text,
    builder: (context, _) => TextField(
      controller: _text,
      keyboardType: widget.keyboard,
      inputFormatters: widget.formatters,
      textInputAction: TextInputAction.done,
      decoration: InputDecoration(
        labelText: widget.label,
        prefixText: widget.prefix,
        isDense: true,
        suffixIcon: _text.text.trim().isEmpty
            ? null
            : IconButton(tooltip: 'Save', icon: const Icon(Icons.check), onPressed: _busy ? null : _submit),
      ),
      onSubmitted: (_) => _submit(),
    ),
  );
}

class _TextDialog extends StatefulWidget {
  const _TextDialog({
    required this.title,
    required this.label,
    required this.text,
    required this.onSave,
    this.max,
    this.lines = 1,
  });
  final String title;
  final String label;
  final String text;
  final int? max;
  final int lines;
  final Future<void> Function(String text) onSave;

  @override
  State<_TextDialog> createState() => _TextDialogState();
}

class _TextDialogState extends State<_TextDialog> {
  late final _text = TextEditingController(text: widget.text);

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FormDialog<void>(
    title: widget.title,
    submitLabel: 'Save',
    onSubmit: () => widget.onSave(_text.text.trim()),
    children: [
      Field(
        _text,
        widget.label,
        required: true,
        autofocus: true,
        lines: widget.lines,
        capitalization: TextCapitalization.sentences,
        validator: (v) => switch (widget.max) {
          final max? when v.characters.length > max => '${v.characters.length - max} too many',
          _ => null,
        },
      ),
      if (widget.max case final max?)
        ListenableBuilder(
          listenable: _text,
          builder: (context, _) =>
              Text('${_text.text.trim().characters.length} of $max characters', style: context.text.bodySmall),
        ),
    ],
  );
}
