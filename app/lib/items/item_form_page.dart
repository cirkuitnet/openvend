import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/errors.dart';
import '../core/format.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';
import '../widgets/money_field.dart';
import '../widgets/page.dart';
import '../widgets/photo_view.dart';
import '../widgets/states.dart';
import '../widgets/tags_field.dart';
import 'draft_section.dart';
import 'marketplace_choices.dart';

class ItemEditLoader extends ConsumerWidget {
  const ItemEditLoader({super.key, required this.id});
  final String id;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final item = ref.watch(itemProvider(id));
    return switch (item) {
      AsyncValue(:final value?) => ItemFormPage(key: ValueKey(id), item: value),
      _ => Scaffold(
        appBar: AppBar(),
        body: AsyncView(
          value: item,
          onRetry: () => ref.invalidate(itemProvider(id)),
          builder: (_) => const SizedBox.shrink(),
        ),
      ),
    };
  }
}

/// A photo on the form: already on the server, or picked and waiting for Save.
sealed class _FormPhoto {
  const _FormPhoto();
  List<PhotoIssue> get issues;
}

final class _SavedPhoto extends _FormPhoto {
  const _SavedPhoto(this.photo);
  final Photo photo;
  @override
  List<PhotoIssue> get issues => photo.issues;
}

final class _NewPhoto extends _FormPhoto {
  _NewPhoto(this.bytes, this.name, this.type);
  final Uint8List bytes;
  final String name;
  final String type;

  /// Null until the server has had a look.
  PhotoCheck? check;
  @override
  List<PhotoIssue> get issues => check?.issues ?? const [];
}

const _typeByExtension = {
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'png': 'image/png',
  'webp': 'image/webp',
  'gif': 'image/gif',
  'avif': 'image/avif',
  'heic': 'image/heic',
  'heif': 'image/heif',
};

String? _imageType(XFile file) {
  final reported = file.mimeType;
  if (reported != null && _typeByExtension.containsValue(reported)) return reported;
  return _typeByExtension[file.name.split('.').last.toLowerCase()];
}

/// Add or edit an item. Nothing is sent until Save, photos included.
class ItemFormPage extends ConsumerStatefulWidget {
  const ItemFormPage({super.key, this.item});
  final ItemDetail? item;

  @override
  ConsumerState<ItemFormPage> createState() => _ItemFormPageState();
}

class _ItemFormPageState extends ConsumerState<ItemFormPage> {
  final _form = GlobalKey<FormState>();
  late final ItemDetail? _item = widget.item;
  late final _title = TextEditingController(text: _item?.title);
  late final _price = TextEditingController(text: centsToInput(_item?.priceCents));
  late final _cost = TextEditingController(text: centsToInput(_item?.costCents));
  late final _quantity = TextEditingController(text: '${_item?.quantity ?? 1}');
  late final _sku = TextEditingController(text: _item?.sku);
  late final _brand = TextEditingController(text: _item?.brand);
  late final _size = TextEditingController(text: _item?.size);
  late final _condition = TextEditingController(text: _item?.condition);
  late final _category = TextEditingController(text: _item?.category);
  late final _description = TextEditingController(text: _item?.description);
  late final _notes = TextEditingController(text: _item?.notes);
  late final _tags = TagsEditor(_item?.tags ?? const [])..addListener(() => setState(() => _edited = true));
  late final String _currency = _item?.currency ?? defaultCurrency;
  late final List<_FormPhoto> _photos = [...?_item?.photos.map(_SavedPhoto.new)];
  final List<String> _removed = [];
  late final _marketplaces = MarketplaceChoices(_item);

  /// Set once the item exists, so a retry after a failed photo upload doesn't add it twice.
  late String? _id = _item?.id;
  bool _edited = false;
  String? _progress;
  String? _error;

  @override
  void dispose() {
    for (final c in [
      _title,
      _price,
      _cost,
      _quantity,
      _sku,
      _brand,
      _size,
      _condition,
      _category,
      _description,
      _notes,
    ]) {
      c.dispose();
    }
    _tags.dispose();
    _marketplaces.dispose();
    super.dispose();
  }

  /// Browsers on phones offer the camera themselves; in the app, ask.
  Future<void> _addPhotos() async {
    final source = kIsWeb ? ImageSource.gallery : await _askSource();
    if (source != null && mounted) await _pick(source);
  }

  Future<ImageSource?> _askSource() => showModalBottomSheet<ImageSource>(
    context: context,
    useRootNavigator: true,
    builder: (context) => SafeArea(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          ListTile(
            leading: const Icon(Icons.photo_camera_outlined),
            title: const Text('Take a photo'),
            onTap: () => Navigator.pop(context, ImageSource.camera),
          ),
          ListTile(
            leading: const Icon(Icons.photo_library_outlined),
            title: const Text('Choose from your photos'),
            onTap: () => Navigator.pop(context, ImageSource.gallery),
          ),
        ],
      ),
    ),
  );

  Future<void> _pick(ImageSource source) async {
    await attempt(context, () async {
      // Plenty for every marketplace, and a fraction of what phone cameras produce.
      const side = 2400.0;
      const quality = 88;
      final picker = ImagePicker();
      final files = source == ImageSource.camera
          ? [?await picker.pickImage(source: source, maxWidth: side, maxHeight: side, imageQuality: quality)]
          : await picker.pickMultiImage(maxWidth: side, maxHeight: side, imageQuality: quality);
      final skipped = <String>[];
      final picked = <_NewPhoto>[];
      for (final f in files) {
        final type = _imageType(f);
        if (type == null) {
          skipped.add(f.name);
        } else {
          picked.add(_NewPhoto(await f.readAsBytes(), f.name, type));
        }
      }
      if (!mounted) return;
      if (picked.isNotEmpty) {
        _editPhotos(() => _photos.addAll(picked));
        unawaited(_check(picked));
      }
      if (skipped.isNotEmpty) showMessage(context, 'Not a photo OpenVend can use: ${skipped.join(', ')}');
    });
  }

  /// Only advice, so a photo that can't be checked is fine.
  Future<void> _check(List<_NewPhoto> photos) async {
    final dio = ref.read(dioProvider);
    for (final photo in photos) {
      try {
        photo.check = await checkPhoto(dio, photo.bytes, photo.type);
      } catch (_) {
        return;
      }
      if (!mounted) return;
      setState(() {});
    }
  }

  void _editPhotos(VoidCallback change) => setState(() {
    change();
    _edited = true;
  });

  void _removePhoto(int i) => _editPhotos(() {
    final photo = _photos.removeAt(i);
    if (photo is _SavedPhoto) _removed.add(photo.photo.id);
  });

  Future<void> _confirmLeave() async {
    if (_progress != null) return;
    final leave = await confirm(
      context,
      title: 'Leave without saving?',
      message: 'What you changed here will be lost.',
      action: 'Leave',
      destructive: true,
    );
    if (leave && mounted) Navigator.pop(context);
  }

  String? _text(TextEditingController c) => c.text.trim().isEmpty ? null : c.text.trim();

  Future<void> _save(ItemStatus? status) async {
    if (_progress != null) return;
    if (!_form.currentState!.validate()) {
      setState(() => _error = 'Fix the fields marked in red, then save again.');
      return;
    }
    setState(() {
      _progress = 'Saving…';
      _error = null;
    });
    try {
      final api = ref.read(apiProvider);
      final dio = ref.read(dioProvider);
      if (_id == null) {
        final created = await api.items.createItem(
          body: ItemFields(
            title: _title.text.trim(),
            currency: _currency,
            description: _description.text.trim(),
            priceCents: (value: parseCents(_price.text)),
            costCents: (value: parseCents(_cost.text)),
            quantity: int.parse(_quantity.text.trim()),
            sku: (value: _text(_sku)),
            brand: (value: _text(_brand)),
            size: (value: _text(_size)),
            condition: (value: _text(_condition)),
            category: (value: _text(_category)),
            notes: _notes.text.trim(),
            tags: _tags.value,
            status: status,
            marketplaces: _marketplaces.toSave(),
          ),
        );
        _id = created.id;
      } else {
        await api.items.updateItem(
          id: _id!,
          body: ItemPatch(
            title: _title.text.trim(),
            description: _description.text.trim(),
            priceCents: (value: parseCents(_price.text)),
            costCents: (value: parseCents(_cost.text)),
            quantity: int.parse(_quantity.text.trim()),
            sku: (value: _text(_sku)),
            brand: (value: _text(_brand)),
            size: (value: _text(_size)),
            condition: (value: _text(_condition)),
            category: (value: _text(_category)),
            notes: _notes.text.trim(),
            tags: _tags.value,
            status: status,
            marketplaces: _marketplaces.toSave(),
          ),
        );
      }
      while (_removed.isNotEmpty) {
        await api.photos.deletePhoto(id: _removed.last);
        _removed.removeLast();
      }
      final total = _photos.whereType<_NewPhoto>().length;
      var done = 0;
      for (var i = 0; i < _photos.length; i++) {
        final photo = _photos[i];
        if (photo is! _NewPhoto) continue;
        setState(() => _progress = 'Uploading photo ${++done} of $total…');
        _photos[i] = _SavedPhoto(await uploadPhoto(dio, _id!, photo.bytes, photo.name, photo.type));
      }
      final ids = _photos.whereType<_SavedPhoto>().map((p) => p.photo.id).toList();
      if (ids.length > 1) {
        await api.photos.reorderPhotos(
          id: _id!,
          body: ReorderPhotosRequest(photoIds: ids),
        );
      }
      if (!mounted) return;
      refreshInventory(ref.invalidate);
      // The next new item starts with the marketplaces of this one.
      ref.invalidate(accountsProvider);
      context.go('/items/$_id');
    } catch (e) {
      if (mounted) setState(() => _error = errorText(e));
    } finally {
      if (mounted) setState(() => _progress = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final isNew = _item == null;
    final isDraft = isNew || _item.status == ItemStatus.draft;
    final busy = _progress != null;
    final skus = ref.watch(skuSettingsProvider).value;
    final numbered = isNew && (skus?.automatic ?? false);

    Widget pair(Widget a, Widget b) => LayoutBuilder(
      builder: (_, box) => box.maxWidth < 420
          ? Column(spacing: 16, children: [a, b])
          : Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              spacing: 16,
              children: [
                Expanded(child: a),
                Expanded(child: b),
              ],
            ),
    );

    return AppPage(
      title: isNew ? 'Add item' : 'Edit item',
      maxWidth: 680,
      children: [
        Form(
          key: _form,
          canPop: !_edited,
          onPopInvokedWithResult: (popped, _) => popped ? null : _confirmLeave(),
          onChanged: _edited ? null : () => setState(() => _edited = true),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 16,
            children: [
              _PhotoStrip(
                photos: _photos,
                onAdd: _addPhotos,
                onRemove: _removePhoto,
                onMakeCover: (i) => _editPhotos(() => _photos.insert(0, _photos.removeAt(i))),
                onMove: (from, to) => _editPhotos(() => _photos.insert(to, _photos.removeAt(from))),
              ),
              if (isNew)
                if (_photos.firstOrNull case _NewPhoto(:final check?) when check.sameCover.isNotEmpty)
                  _SameCover(check.sameCover),
              DraftSection(
                isNew: isNew,
                photos: [
                  for (final p in _photos)
                    ...switch (p) {
                      // No address: a marketplace photo the server hasn't downloaded yet.
                      _SavedPhoto(:final photo) => [if (photo.url != null) (id: photo.id, bytes: null, type: null)],
                      _NewPhoto(:final bytes, :final type) => [(id: null, bytes: bytes, type: type)],
                    },
                ],
                title: _title,
                description: _description,
                brand: _brand,
                size: _size,
                condition: _condition,
                category: _category,
                tags: _tags,
              ),
              Field(_title, 'Title', required: true, capitalization: TextCapitalization.sentences),
              pair(
                MoneyField(_price, 'Price', currency: _currency),
                MoneyField(_cost, 'What you paid', currency: _currency, help: 'Only you see this'),
              ),
              MarketplaceChoicesCard(
                choices: _marketplaces,
                price: _price,
                currency: _currency,
                title: _title,
                description: _description,
                brand: _brand,
                size: _size,
                condition: _condition,
                category: _category,
                onEdited: () => setState(() => _edited = true),
              ),
              pair(Field(_brand, 'Brand', capitalization: TextCapitalization.words), Field(_size, 'Size')),
              pair(
                Field(
                  _condition,
                  'Condition',
                  hint: 'Pre-owned, new with tags…',
                  capitalization: TextCapitalization.sentences,
                ),
                Field(_category, 'Category', capitalization: TextCapitalization.sentences),
              ),
              Field(_description, 'Description', lines: 5, capitalization: TextCapitalization.sentences),
              pair(
                Field(
                  _sku,
                  'SKU',
                  help: numbered
                      ? 'Leave it empty to use the next number, ${skus!.next}. Matching SKUs link marketplace listings '
                            'to this item automatically.'
                      : 'Matching SKUs link marketplace listings to this item automatically',
                  hint: numbered ? skus!.next : null,
                  labelAbove: numbered,
                  button: skus == null
                      ? null
                      : IconButton(
                          tooltip: 'Use the next number, ${skus.next}',
                          icon: const Icon(Icons.pin_outlined),
                          onPressed: () => _sku.text = skus.next,
                        ),
                ),
                Field(
                  _quantity,
                  'Quantity',
                  required: true,
                  keyboard: TextInputType.number,
                  validator: (v) => (int.tryParse(v) ?? -1) < 0 ? 'Enter a whole number' : null,
                ),
              ),
              TagsField(_tags),
              Field(_notes, 'Private notes', lines: 2, hint: 'Where it is stored, flaws to photograph…'),
              if (_error != null) ErrorNote(_error!),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  FilledButton(
                    onPressed: busy ? null : () => _save(isDraft ? ItemStatus.active : null),
                    child: Text(
                      _progress ??
                          (isNew
                              ? 'Add item'
                              : isDraft
                              ? 'Save as for sale'
                              : 'Save'),
                    ),
                  ),
                  if (isDraft)
                    OutlinedButton(
                      onPressed: busy ? null : () => _save(ItemStatus.draft),
                      child: const Text('Save draft'),
                    ),
                ],
              ),
            ],
          ),
        ),
      ],
    );
  }
}

String _issueLabel(PhotoIssue issue) => switch (issue) {
  PhotoIssue.dark => 'Dark',
  PhotoIssue.blurry => 'Blurry',
  _ => issue.toJson(),
};

/// The new cover photo is already the cover of something else.
class _SameCover extends StatelessWidget {
  const _SameCover(this.items);
  final List<ItemCard> items;

  @override
  Widget build(BuildContext context) => Card(
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
          child: Semantics(liveRegion: true, child: Text('You may already have this', style: context.text.titleSmall)),
        ),
        for (final item in items)
          ListTile(
            leading: ClipRRect(
              borderRadius: BorderRadius.circular(6),
              child: SizedBox.square(dimension: 44, child: PhotoView(item.coverPhotoUrl, thumbnail: 44)),
            ),
            title: Text(item.title, maxLines: 2, overflow: TextOverflow.ellipsis),
            subtitle: Text('${money(item.priceCents, item.currency)}, ${itemStatusLabel(item.status).toLowerCase()}'),
            trailing: const Icon(Icons.chevron_right),
            // On top of the form, so Back returns to it.
            onTap: () => context.push('/items/${item.id}'),
          ),
        const SizedBox(height: 8),
      ],
    ),
  );
}

class _PhotoStrip extends StatelessWidget {
  const _PhotoStrip({
    required this.photos,
    required this.onAdd,
    required this.onRemove,
    required this.onMakeCover,
    required this.onMove,
  });
  final List<_FormPhoto> photos;
  final VoidCallback onAdd;
  final void Function(int index) onRemove;
  final void Function(int index) onMakeCover;
  final void Function(int from, int to) onMove;

  static const _size = 112.0;

  @override
  Widget build(BuildContext context) => Wrap(
    spacing: 10,
    runSpacing: 10,
    children: [
      for (final (i, photo) in photos.indexed) _tile(context, i, photo),
      SizedBox.square(
        dimension: _size,
        child: OutlinedButton(
          style: OutlinedButton.styleFrom(
            padding: EdgeInsets.zero,
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
          ),
          onPressed: onAdd,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.add_a_photo_outlined, color: context.colors.primary),
              const SizedBox(height: 6),
              const Text('Add photos'),
            ],
          ),
        ),
      ),
    ],
  );

  Widget _tile(BuildContext context, int i, _FormPhoto photo) {
    final image = ClipRRect(
      borderRadius: BorderRadius.circular(10),
      child: SizedBox.square(
        dimension: _size,
        child: switch (photo) {
          _SavedPhoto(:final photo) => PhotoView(photo.url, thumbnail: _size),
          _NewPhoto(:final bytes) => Image.memory(
            bytes,
            fit: BoxFit.cover,
            cacheWidth: 336,
            errorBuilder: (_, _, _) => const PhotoView(null),
          ),
        },
      ),
    );
    final tile = MenuAnchor(
      builder: (_, menu, _) => Semantics(
        button: true,
        label: ['Photo ${i + 1}', if (i == 0) 'cover', ...photo.issues.map(_issueLabel)].join(', '),
        hint: 'Options',
        child: InkWell(
          onTap: () => menu.isOpen ? menu.close() : menu.open(),
          child: Stack(
            children: [
              image,
              if (i == 0)
                Positioned(
                  left: 6,
                  bottom: 6,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                    decoration: BoxDecoration(
                      color: context.colors.surfaceContainerLowest,
                      borderRadius: BorderRadius.circular(4),
                    ),
                    child: Text('Cover', style: context.text.labelSmall),
                  ),
                ),
              if (photo.issues.isNotEmpty)
                Positioned(
                  left: 6,
                  top: 6,
                  child: Container(
                    padding: const EdgeInsets.fromLTRB(4, 2, 6, 2),
                    decoration: BoxDecoration(
                      color: context.colors.inverseSurface,
                      borderRadius: BorderRadius.circular(4),
                    ),
                    child: Row(
                      spacing: 4,
                      children: [
                        Icon(Icons.warning_amber_rounded, size: 14, color: context.colors.onInverseSurface),
                        Text(
                          photo.issues.length > 1 ? 'Dark, blurry' : _issueLabel(photo.issues.single),
                          style: context.text.labelSmall?.copyWith(color: context.colors.onInverseSurface),
                        ),
                      ],
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
      menuChildren: [
        if (i > 0) MenuItemButton(onPressed: () => onMakeCover(i), child: const Text('Make cover')),
        if (i > 0) MenuItemButton(onPressed: () => onMove(i, i - 1), child: const Text('Move left')),
        if (i < photos.length - 1) MenuItemButton(onPressed: () => onMove(i, i + 1), child: const Text('Move right')),
        MenuItemButton(onPressed: () => onRemove(i), child: const Text('Remove')),
      ],
    );
    return DragTarget<int>(
      onWillAcceptWithDetails: (d) => d.data != i,
      onAcceptWithDetails: (d) => onMove(d.data, i),
      builder: (context, over, _) => LongPressDraggable<int>(
        data: i,
        delay: const Duration(milliseconds: 200),
        feedback: Material(
          color: Colors.transparent,
          child: Opacity(opacity: 0.85, child: image),
        ),
        childWhenDragging: Opacity(opacity: 0.3, child: image),
        child: DecoratedBox(
          position: DecorationPosition.foreground,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(10),
            border: over.isEmpty ? null : Border.all(color: context.colors.primary, width: 3),
          ),
          child: tile,
        ),
      ),
    );
  }
}
