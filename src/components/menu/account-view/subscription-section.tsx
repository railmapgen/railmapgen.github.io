import { Alert, Button, Card, List, Stack, Text, Title } from '@mantine/core';
import { RMSection, RMSectionBody, RMSectionHeader } from '@railmapgen/mantine-components';
import { useTranslation } from 'react-i18next';
import { MdWarning } from 'react-icons/md';
import { useRootDispatch, useRootSelector } from '../../../redux';
import { setIsRedeemModalOpen, setRedeemModalContext } from '../../../redux/app/app-slice';
import RedeemModal from '../../modal/redeem-modal';

const DAYS_TO_REMIND_RENEW = 90;
const MILLISECONDS_TO_REMIND_RENEW = DAYS_TO_REMIND_RENEW * 24 * 60 * 60 * 1000;

const SubscriptionSection = () => {
    const { t } = useTranslation();

    const { activeSubscriptions } = useRootSelector(state => state.account);
    const dispatch = useRootDispatch();
    const isRedeemModalOpen = useRootSelector(state => state.app.isRedeemModalOpen);

    const noneSubscription = !activeSubscriptions.RMP_CLOUD && !activeSubscriptions.RMP_EXPORT;

    return (
        <RMSection>
            <RMSectionHeader align="center">
                <Title order={3} size="h5">
                    {t('All subscriptions')}
                </Title>
                <Button
                    variant="subtle"
                    size="xs"
                    ml="auto"
                    onClick={() => {
                        dispatch(setRedeemModalContext({ source: 'account_panel' }));
                        dispatch(setIsRedeemModalOpen(true));
                    }}
                >
                    {t('Redeem')}
                </Button>
            </RMSectionHeader>

            <RMSectionBody direction="column" gap="xs">
                {noneSubscription && (
                    <Card withBorder shadow="sm">
                        <Card.Section p="xs">
                            <Text fw="bold">{t('Rail Map Painter')}</Text>
                        </Card.Section>
                        <Stack gap="xs">
                            <Text>{t('With this subscription, the following features are unlocked:')}</Text>
                            <List withPadding>
                                <List.Item>{t('PRO features')}</List.Item>
                                <List.Item>{t('Sync 99 more saves')}</List.Item>
                                <List.Item>{t('Unlimited master nodes')}</List.Item>
                                <List.Item>{t('Unlimited parallel lines')}</List.Item>
                                <List.Item>{t('Random station names')}</List.Item>
                                <List.Item>{t('Export super large images')}</List.Item>
                                <List.Item>{t('Share saves with others')}</List.Item>
                                <List.Item>{t('Sync 50 images')}</List.Item>
                            </List>

                            <Text>
                                {t('Expires at:')} {t('Not applicable')}
                            </Text>
                        </Stack>
                    </Card>
                )}

                {Object.entries(activeSubscriptions)
                    // eslint-disable-next-line @typescript-eslint/no-unused-vars
                    .filter(([_, expires]) => expires)
                    .map(([type, expires]) => (
                        <Card key={type} withBorder shadow="sm">
                            <Card.Section p="xs">
                                <Text fw="bold">{t(type)}</Text>
                            </Card.Section>
                            <Stack gap="xs">
                                <Text>
                                    {t('Expires at:')} {new Date(expires).toLocaleString()}
                                </Text>
                                <Button
                                    color="blue"
                                    onClick={() => {
                                        dispatch(setRedeemModalContext({ source: 'renew_button' }));
                                        dispatch(setIsRedeemModalOpen(true));
                                    }}
                                >
                                    {t('Renew')}
                                </Button>
                                {new Date(expires).getTime() - new Date().getTime() < MILLISECONDS_TO_REMIND_RENEW && (
                                    <Alert
                                        title={t('Renew now and get an extra 45 days!')}
                                        color="yellow"
                                        icon={<MdWarning />}
                                    />
                                )}
                            </Stack>
                        </Card>
                    ))}
            </RMSectionBody>

            <RedeemModal opened={isRedeemModalOpen} onClose={() => dispatch(setIsRedeemModalOpen(false))} />
        </RMSection>
    );
};

export default SubscriptionSection;
