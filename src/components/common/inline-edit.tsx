import React, { useState, useRef, useEffect } from 'react';
import { Textarea, TextInput, Text, ActionIcon, Group, useMantineTheme } from '@mantine/core';
import { MdOutlineDriveFileRenameOutline } from 'react-icons/md';

interface InlineEditProps {
    initialValue: string;
    onSave: (newValue: string) => void;
    fontWeight?: React.CSSProperties['fontWeight'];
    iconVariant?: string;
    textInputWidth?: string;
    placeholder?: string;
    emptyPlaceholder?: string;
    multiline?: boolean;
    maxLength?: number;
}

function InlineEdit(props: InlineEditProps) {
    const {
        initialValue,
        onSave,
        fontWeight = 'bold',
        iconVariant,
        textInputWidth,
        placeholder = '...',
        emptyPlaceholder = '(empty)',
        multiline = false,
        maxLength,
    } = props;
    const theme = useMantineTheme();
    const [isEditing, setIsEditing] = useState(false);
    const [value, setValue] = useState(initialValue);
    const inputRef = useRef<HTMLInputElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const [initialValueOnEdit, setInitialValueOnEdit] = useState(''); // Store the initial value when editing starts, used for cancellation

    useEffect(() => {
        if (!isEditing) {
            setValue(initialValue);
        }
    }, [initialValue, isEditing]);

    // Effect: When entering edit mode, automatically focus the input field and select all text
    useEffect(() => {
        if (!isEditing) return;
        const activeElement = multiline ? textareaRef.current : inputRef.current;
        if (activeElement) {
            activeElement.focus();
            activeElement.select();
        }
    }, [isEditing, multiline]);

    const handleEditClick = () => {
        setInitialValueOnEdit(value); // Record the current value for potential cancellation
        setIsEditing(true);
        // Focus operation is handled by useEffect
    };

    const handleSave = () => {
        if (value !== initialValueOnEdit) {
            // Only call onSave if the value has changed
            onSave(value);
        }
        setIsEditing(false);
    };

    const handleCancel = () => {
        setValue(initialValueOnEdit); // Restore the value to what it was before editing
        setIsEditing(false);
    };

    const handleChange = (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        setValue(event.currentTarget.value);
    };

    const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'Enter') {
            handleSave();
        } else if (event.key === 'Escape') {
            handleCancel();
        }
    };

    const handleTextareaKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault();
            handleSave();
        } else if (event.key === 'Escape') {
            event.preventDefault();
            handleCancel();
        }
    };

    const handleBlur = () => {
        handleSave();
    };

    if (isEditing) {
        if (multiline) {
            return (
                <Textarea
                    ref={textareaRef}
                    value={value}
                    onChange={handleChange}
                    onKeyDown={handleTextareaKeyDown}
                    onBlur={handleBlur}
                    placeholder={placeholder}
                    autosize
                    minRows={2}
                    maxRows={6}
                    maxLength={maxLength}
                    style={{ width: '100%' }}
                    styles={{ input: { fontWeight } }}
                />
            );
        }
        return (
            <Group gap="xs" wrap="nowrap" style={{ width: textInputWidth }}>
                <TextInput
                    ref={inputRef}
                    value={value}
                    onChange={handleChange}
                    onKeyDown={handleInputKeyDown}
                    onBlur={handleBlur}
                    placeholder={placeholder}
                    styles={{ input: { fontWeight } }}
                />
            </Group>
        );
    } else {
        // Display mode: Show text and edit button
        return (
            <Group
                gap="xs"
                wrap="nowrap"
                flex="1"
                p="0"
                onClick={handleEditClick} // Clicking the text area can also start editing (optional)
                style={{
                    cursor: 'pointer',
                    padding: `calc(${theme.spacing.xs} / 2) ${theme.spacing.xs}`, // Simulate input padding to reduce jumping during switching
                    minHeight: '36px', // Set minimum height to roughly match TextInput's default height
                    display: 'flex',
                    alignItems: 'center',
                    borderRadius: theme.radius.sm,
                    '&:hover': {
                        // Provide some feedback on hover
                        backgroundColor: theme.colors.gray[0],
                    },
                }}
            >
                <Text fw={fontWeight} style={{ flexGrow: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                    {value || emptyPlaceholder}
                </Text>
                <ActionIcon
                    variant={iconVariant}
                    color={iconVariant == 'subtle' ? 'gray' : undefined} // special case for account-info
                    onClick={e => {
                        e.stopPropagation();
                        handleEditClick();
                    }}
                    title="Edit"
                >
                    <MdOutlineDriveFileRenameOutline size={16} />
                </ActionIcon>
            </Group>
        );
    }
}

export default InlineEdit;
